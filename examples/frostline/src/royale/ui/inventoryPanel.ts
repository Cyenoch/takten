import { attachments, backpacks, evo, healing, helmets, knockdown, weapons } from "@project/tables";
import type { EntityId, World } from "@takten/ecs";
import type { TablesApi } from "@takten/tables";
import {
  Box,
  Column,
  FocusScope,
  For,
  Grid,
  Icon,
  Row,
  Scroll,
  Show,
  Text,
  computed,
  pollStore,
  repeat,
  signal,
  useUi,
  watch,
  type FocusShortcuts,
  type ReadSignal,
  type UiChild,
  type UiNode,
} from "@takten/ui";
import { reserves } from "../arsenal";
import { weaponStats } from "../attachments";
import { capacity, stackLimit, type Kit, type Operation } from "../inventory";
import { gridSlots, Inventory, Shield, Weapon } from "../items";
import {
  MOUNTS,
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
  cardBg,
  crimson,
  gold,
  ice,
  itemLabel,
  itemTier,
  lime,
  padButton,
  safeBounds,
  strongBorder,
  subtleBorder,
  sunkenBg,
  surfaceBg,
  textMuted,
  textPrimary,
  tierColor,
  topRightClearance,
  transferErrorLabel,
  type HealId,
  type PanelController,
  type Prompts,
  type RoyaleUiCommands,
} from "./shared";

export * from "./inventoryCompare";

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

/**
 * Apex-style slot-grid inventory (8/10/12/14/16 cells), 2-weapon attachment loadout with live
 * upgrade comparison, nearby ground loot, and 16-slot container / death-box inspection panel.
 */
export function royaleInventoryPanel(options: RoyaleInventoryPanelOptions): UiChild {
  const { world, tables, actor, prompts, panels, commands, nearbyRange = 2 } = options;
  const { label, touch, pad, reduced } = prompts;
  const ui = useUi();

  const open = () => panels.panel() === "inventory" || panels.panel() === "container";
  const selected = signal<Selection | undefined>(undefined);
  const swapTargetGun = signal<0 | 1>(0);
  const toast = signal<{ readonly text: string; readonly error: boolean } | undefined>(undefined);

  // Reset transient selection and status toast on open/close transitions.
  watch(() => {
    open();
    selected.set(undefined);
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
      return {
        revision: kit?.revision ?? 0,
        kit,
        slotsCap,
        guns: [g0, g1] as const,
        evoState,
        kdState,
        nearby,
        container,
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
      const isPack = tables.has(backpacks, item);
      const isHelm = tables.has(helmets, item);
      if (isPack) {
        const cand = tables.get(backpacks, item);
        const cur = tables.get(backpacks, kit.backpack);
        if (cand.level <= cur.level) {
          dispatchTransfer({ kind: "exchange", source, slot, revision, to: "backpack" });
          return;
        }
      }
      if (isHelm && kit.helmet !== "none") {
        const cand = tables.get(helmets, item);
        const cur = tables.get(helmets, kit.helmet);
        if (cand.level <= cur.level) {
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
        keys: ["Tab"],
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
        keys: ["KeyF"],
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
    const cellSize = () => (touch() ? 60 : compact() ? 52 : 60);
    const fade = reduced() ? false : { opacity: 0, transition: "fast" as const };

    function renderWeaponCard(gunIndex: 0 | 1): UiNode {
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

      return Column(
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
          width: "100%",
          padding: 10,
          gap: 6,
          radius: 6,
          background: () => (active() ? "#15324df0" : cardBg),
          borderWidth: () => (active() || swapTargetGun() === gunIndex ? 1.5 : 1),
          borderColor: () => (active() ? lime : swapTargetGun() === gunIndex ? ice : subtleBorder),
          hoverStyle: { borderColor: lime },
          focusStyle: {
            borderColor: lime,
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
          Row({ justify: "between", align: "center", width: "100%", gap: 8 }, [
            Row({ gap: 6, align: "center" }, [
              Box(
                {
                  width: 22,
                  height: 22,
                  radius: 3,
                  align: "center",
                  justify: "center",
                  background: () => (active() ? lime : "#1b334e"),
                },
                Text(String(gunIndex + 1), {
                  fontSize: 12,
                  fontWeight: "bold",
                  color: () => (active() ? "#081728" : textPrimary),
                }),
              ),
              Text(
                () => {
                  const g = gun();
                  return g && g.gun !== "none"
                    ? itemLabel(tables, g.gun, prompts)
                    : label("Empty Weapon Slot", "空武器槽");
                },
                {
                  fontSize: 15,
                  fontWeight: "bold",
                  color: () => (active() ? lime : textPrimary),
                  textWrap: "none",
                },
              ),
            ]),
            Show(
              () => stats() !== undefined,
              () =>
                Row({ gap: 8, align: "center" }, [
                  Text(() => ammoLabel(stats()!.ammo, prompts), {
                    fontSize: 11,
                    fontWeight: "bold",
                    color: () => ammoColor(stats()!.ammo),
                    textWrap: "none",
                  }),
                  Text(() => `${gun()!.loaded}/${stats()!.magazine}  +${ammoCount()}`, {
                    fontSize: 13,
                    fontWeight: "bold",
                    tabularNumbers: true,
                    color: textPrimary,
                    textWrap: "none",
                  }),
                ]),
            ),
          ]),
          Show(
            () => gun() !== undefined && gun()!.gun !== "none",
            () =>
              Row(
                { gap: 6, width: "100%", wrap: true },
                MOUNTS.map((mountKey) => {
                  const fitted = () => gun()?.[mountKey] ?? "none";
                  const tier = () => itemTier(tables, fitted());
                  const cmp = () => {
                    const c = attachmentComparison();
                    return c && c.mount === mountKey ? c : undefined;
                  };
                  return Row(
                    {
                      role: "button",
                      focusable: true,
                      label: () =>
                        `${mountKey}: ${fitted() === "none" ? label("None", "无") : itemLabel(tables, fitted(), prompts)}`,
                      paddingX: 6,
                      paddingY: 4,
                      gap: 4,
                      radius: 4,
                      background: sunkenBg,
                      borderWidth: 1,
                      borderColor: () => {
                        const c = cmp();
                        if (c?.compatible) return verdictBadge(c.verdict).color;
                        return fitted() !== "none" ? tierColor(tier().level) : subtleBorder;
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
                    [
                      Text(
                        () =>
                          fitted() === "none"
                            ? mountKey.slice(0, 3).toUpperCase()
                            : itemLabel(tables, fitted(), prompts),
                        {
                          fontSize: 11,
                          fontWeight: "bold",
                          color: () => (fitted() === "none" ? "#6d849e" : tierColor(tier().level)),
                          textWrap: "none",
                        },
                      ),
                      Show(
                        () => cmp() !== undefined && cmp()!.compatible,
                        () =>
                          Text(() => verdictBadge(cmp()!.verdict).glyph, {
                            fontSize: 11,
                            fontWeight: "bold",
                            color: () => verdictBadge(cmp()!.verdict).color,
                          }),
                      ),
                    ],
                  );
                }),
              ),
          ),
          Show(
            () => {
              const c = attachmentComparison();
              return Boolean(c && c.compatible);
            },
            () =>
              Row({ gap: 6, align: "center" }, [
                Text(() => verdictBadge(attachmentComparison()!.verdict).glyph, {
                  fontSize: 12,
                  fontWeight: "bold",
                  color: () => verdictBadge(attachmentComparison()!.verdict).color,
                }),
                Text(() => formatComparisonDelta(attachmentComparison()!, prompts), {
                  fontSize: 11,
                  color: () => verdictBadge(attachmentComparison()!.verdict).color,
                }),
              ]),
          ),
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
      const maxStack = () => {
        const id = item();
        if (id === "none") return 0;
        return stackLimit(tables, id);
      };

      return Column(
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
          padding: 4,
          justify: "between",
          align: "center",
          radius: 5,
          background: () =>
            locked()
              ? "#040c1788"
              : isSelected()
                ? "#1b3a58f2"
                : item() === "none"
                  ? sunkenBg
                  : cardBg,
          borderWidth: () => (isSelected() ? 2 : 1),
          borderColor: () =>
            locked()
              ? "#1b2e4344"
              : isSelected()
                ? lime
                : item() === "none"
                  ? subtleBorder
                  : tierColor(tier().level, tier().isEvo),
          opacity: () => (locked() ? 0.35 : 1),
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
          Text(
            () =>
              locked()
                ? "—"
                : item() === "none"
                  ? String(index + 1)
                  : itemLabel(tables, item(), prompts),
            {
              fontSize: 10,
              fontWeight: "bold",
              color: () => (item() === "none" ? "#4c6480" : tierColor(tier().level, tier().isEvo)),
              textAlign: "center",
              maxLines: 2,
            },
          ),
          Show(
            () => !locked() && item() !== "none",
            () =>
              Text(() => `${qty()}/${maxStack()}`, {
                fontSize: 11,
                fontWeight: "bold",
                tabularNumbers: true,
                color: textPrimary,
                textWrap: "none",
              }),
          ),
        ],
      );
    }

    function renderLootRow(entrySignal: ReadSignal<LootRowModel>): UiNode {
      const tier = () => itemTier(tables, entrySignal().item);
      const equipCmp = () => {
        // Track reactive inventory & shield fields so adjacent loot comparisons refresh live while panel stays open.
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
          gap: 6,
          radius: 4,
          background: cardBg,
          borderWidth: 1,
          borderColor: () => tierColor(tier().level, tier().isEvo),
          hoverStyle: { borderColor: lime, background: "#173352f0" },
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
          Column({ align: "start", gap: 1, grow: 1 }, [
            Text(() => itemLabel(tables, entrySignal().item, prompts), {
              fontSize: 12,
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
        background: "#030d1cd6",
        enter: fade,
        exit: fade,
        onBack: () => {
          panels.close();
          return true;
        },
      },
      () => [
        Column(
          {
            position: "absolute",
            left: () => bounds().left,
            top: () => bounds().top,
            width: () => bounds().width,
            height: () => bounds().height,
            gap: 10,
            padding: 12,
            radius: 8,
            background: surfaceBg,
            borderWidth: 1,
            borderColor: strongBorder,
          },
          [
            Row({ justify: "between", align: "center", width: "100%", gap: 10 }, [
              Row({ gap: 10, align: "center" }, [
                Text(
                  () =>
                    state.container?.kind === "death_box"
                      ? label("DEATH BOX", "战利品箱")
                      : state.container
                        ? label("CONTAINER", "补给箱")
                        : label("INVENTORY", "背包与装备"),
                  {
                    fontSize: 18,
                    fontWeight: "bold",
                    italic: true,
                    color: lime,
                    letterSpacing: 1.1,
                  },
                ),
                Text(
                  () =>
                    `${label("Slots", "容量")} ${usedSlots()}/${state.slotsCap} · ${
                      state.kit ? itemLabel(tables, state.kit.backpack, prompts) : ""
                    }`,
                  {
                    fontSize: 12,
                    fontWeight: "bold",
                    color: textMuted,
                    tabularNumbers: true,
                  },
                ),
              ]),
              Row({ gap: 8, align: "center" }, [
                Show(
                  () => toast() !== undefined,
                  () =>
                    Box(
                      {
                        paddingX: 8,
                        paddingY: 4,
                        radius: 4,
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
                Row(
                  {
                    role: "button",
                    focusable: true,
                    autoFocus: true,
                    label: () => label("Close Inventory", "关闭背包"),
                    height: 36,
                    paddingX: 10,
                    gap: 6,
                    align: "center",
                    radius: 4,
                    background: cardBg,
                    borderWidth: 1,
                    borderColor: subtleBorder,
                    hoverStyle: { borderColor: lime, color: lime },
                    focusStyle: { borderColor: lime, outlineWidth: 2, outlineColor: "#ffffff" },
                    onPress: () => panels.close(),
                  },
                  [
                    Icon({ name: "close", size: 15 }),
                    Text(
                      () =>
                        touch()
                          ? label("Close", "关闭")
                          : pad()
                            ? `${label("Close", "关闭")} [${padButton(prompts, 1)}]`
                            : `${label("Close", "关闭")} [Tab]`,
                      { fontSize: 12, fontWeight: "bold" },
                    ),
                  ],
                ),
              ]),
            ]),

            Row({ grow: 1, width: "100%", gap: 12, align: "stretch" }, [
              Column(
                {
                  width: () => Math.max(200, Math.min(310, bounds().width * 0.34)),
                  height: "100%",
                  gap: 8,
                  padding: 8,
                  radius: 6,
                  background: sunkenBg,
                  borderWidth: 1,
                  borderColor: subtleBorder,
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
                                ? label("DEATH BOX (16 SLOTS)", "战利品箱 (16格)")
                                : label("CONTAINER", "容器物资"),
                            { fontSize: 12, fontWeight: "bold", color: gold },
                          ),
                          Show(
                            () => state.container?.recoveryAvailable === true,
                            () =>
                              Text(label("RESPAWN READY [Hold F]", "可长按 F 召回队友"), {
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
                                  fontSize: 12,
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
                          Text(label("NEARBY GROUND LOOT", "附近地面物资"), {
                            fontSize: 12,
                            fontWeight: "bold",
                            color: ice,
                          }),
                          Text(() => String(state.nearby.length), {
                            fontSize: 12,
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
                                  fontSize: 12,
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

              Scroll(
                { scroll: "vertical", scrollbar: true, grow: 1, height: "100%" },
                Column({ width: "100%", gap: 10 }, [
                  Row({ width: "100%", gap: 8, wrap: true }, [
                    Column(
                      {
                        grow: 1,
                        minWidth: 118,
                        padding: 8,
                        radius: 5,
                        background: cardBg,
                        borderWidth: 1,
                        borderColor: () => {
                          const row = state.evoState
                            ? tables.tryGet(evo, state.evoState.item)
                            : undefined;
                          return tierColor(row?.level ?? 0, true);
                        },
                      },
                      [
                        Text(label("EVO SHIELD", "进化护甲"), { fontSize: 10, color: textMuted }),
                        Text(
                          () => {
                            const s = state.evoState;
                            const row = s ? tables.tryGet(evo, s.item) : undefined;
                            return row
                              ? `Lv${row.level} · ${s!.charge}/${row.hp}`
                              : label("None", "无");
                          },
                          {
                            fontSize: 13,
                            fontWeight: "bold",
                            tabularNumbers: true,
                            color: () => {
                              const row = state.evoState
                                ? tables.tryGet(evo, state.evoState.item)
                                : undefined;
                              return tierColor(row?.level ?? 0, true);
                            },
                          },
                        ),
                      ],
                    ),
                    Column(
                      {
                        grow: 1,
                        minWidth: 104,
                        padding: 8,
                        radius: 5,
                        background: cardBg,
                        borderWidth: 1,
                        borderColor: () => {
                          const id = state.kit?.helmet ?? "none";
                          return tierColor(itemTier(tables, id).level);
                        },
                      },
                      [
                        Text(label("HELMET", "头盔"), { fontSize: 10, color: textMuted }),
                        Text(
                          () => {
                            const id = state.kit?.helmet ?? "none";
                            if (id === "none") return label("None", "无");
                            const row = tables.get(helmets, id);
                            return `Lv${row.level} (-${Math.round(row.bonusReduction * 100)}%)`;
                          },
                          {
                            fontSize: 13,
                            fontWeight: "bold",
                            color: () =>
                              tierColor(itemTier(tables, state.kit?.helmet ?? "none").level),
                          },
                        ),
                      ],
                    ),
                    Column(
                      {
                        grow: 1,
                        minWidth: 118,
                        padding: 8,
                        radius: 5,
                        background: cardBg,
                        borderWidth: 1,
                        borderColor: () => {
                          const row = state.kdState
                            ? tables.tryGet(knockdown, state.kdState.item)
                            : undefined;
                          return tierColor(row?.level ?? 0);
                        },
                      },
                      [
                        Text(label("KNOCKDOWN", "击倒护盾"), { fontSize: 10, color: textMuted }),
                        Text(
                          () => {
                            const s = state.kdState;
                            const row = s ? tables.tryGet(knockdown, s.item) : undefined;
                            return row
                              ? `Lv${row.level} · ${s!.charge}/${row.hp}`
                              : label("None", "无");
                          },
                          {
                            fontSize: 13,
                            fontWeight: "bold",
                            tabularNumbers: true,
                            color: () => {
                              const row = state.kdState
                                ? tables.tryGet(knockdown, state.kdState.item)
                                : undefined;
                              return tierColor(row?.level ?? 0);
                            },
                          },
                        ),
                      ],
                    ),
                  ]),

                  Column({ width: "100%", gap: 6 }, [renderWeaponCard(0), renderWeaponCard(1)]),

                  Column({ width: "100%", gap: 6 }, [
                    Row({ justify: "between", align: "center", width: "100%" }, [
                      Text(
                        () =>
                          `${label("BACKPACK GRID", "背包格子")} (${usedSlots()}/${state.slotsCap})`,
                        { fontSize: 12, fontWeight: "bold", color: textPrimary },
                      ),
                      Row({ gap: 6 }, [
                        Row(
                          {
                            role: "button",
                            focusable: true,
                            label: () => label("Split Half", "拆分一半"),
                            paddingX: 8,
                            paddingY: 4,
                            radius: 4,
                            background: cardBg,
                            borderWidth: 1,
                            borderColor: subtleBorder,
                            hoverStyle: { borderColor: lime, color: lime },
                            onPress: splitSelected,
                          },
                          Text(
                            () =>
                              touch() ? label("Split", "拆分") : `${label("Split", "拆分")} [H]`,
                            { fontSize: 11, fontWeight: "bold" },
                          ),
                        ),
                        Row(
                          {
                            role: "button",
                            focusable: true,
                            label: () => label("Drop", "丢弃"),
                            paddingX: 8,
                            paddingY: 4,
                            radius: 4,
                            background: cardBg,
                            borderWidth: 1,
                            borderColor: subtleBorder,
                            hoverStyle: { borderColor: crimson, color: crimson },
                            onPress: () => dropSelected(false),
                          },
                          Text(
                            () =>
                              touch() ? label("Drop", "丢弃") : `${label("Drop", "丢弃")} [X]`,
                            { fontSize: 11, fontWeight: "bold" },
                          ),
                        ),
                        Row(
                          {
                            role: "button",
                            focusable: true,
                            label: () => label("Holster", "收枪"),
                            paddingX: 8,
                            paddingY: 4,
                            radius: 4,
                            background: cardBg,
                            borderWidth: 1,
                            borderColor: subtleBorder,
                            hoverStyle: { borderColor: ice, color: ice },
                            onPress: () => commands.drawWeapon?.("holstered"),
                          },
                          Text(
                            () =>
                              touch()
                                ? label("Holster", "收枪")
                                : `${label("Holster", "收枪")} [3]`,
                            { fontSize: 11, fontWeight: "bold" },
                          ),
                        ),
                      ]),
                    ]),
                    Grid(
                      {
                        columns: () => repeat(4, cellSize()),
                        gap: 6,
                      },
                      Array.from({ length: gridSlots }, (_, i) => renderGridCell(i)),
                    ),
                  ]),
                ]),
              ),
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
