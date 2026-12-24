import { backpacks, evo, helmets, knockdown, ordnance, weapons } from "@project/tables";
import type { EntityId, World } from "@takten/ecs";
import type { TablesApi } from "@takten/tables";
import {
  Box,
  Column,
  Row,
  Show,
  Text,
  pollStore,
  useUi,
  type Color,
  type UiChild,
} from "@takten/ui";
import { reserves } from "../arsenal";
import { weaponStats } from "../attachments";
import { capacity } from "../inventory";
import { Inventory, Shield, Weapon } from "../items";
import { Life, Match, Member, Ring, Squad } from "../match";
import { exposed } from "../storm";
import { Transform3D } from "@takten/transform";
import {
  amber,
  ammoColor,
  cardBg,
  clock,
  crimson,
  gold,
  ice,
  lime,
  sunkenBg,
  subtleBorder,
  textMuted,
  textPrimary,
  tierColor,
  topRightClearance,
  type AmmoId,
  type OrdnanceId,
  type PanelController,
  type Prompts,
  type RoyaleUiCommands,
} from "./shared";

export interface HudWeaponSlot {
  readonly index: 0 | 1;
  readonly slot: "primary" | "secondary";
  readonly gunId: string;
  readonly name: string;
  readonly ammoFamily: AmmoId;
  readonly loaded: number;
  readonly magazine: number;
  readonly reserve: number;
  readonly opticBadge: string;
  readonly active: boolean;
}

export interface HudTeammateState {
  readonly actor: number;
  readonly phase: "alive" | "downed" | "eliminated" | "respawning";
  readonly health: number;
  readonly downedHealth: number;
  readonly bleedOutSec: number;
  readonly evoLevel: number;
  readonly evoCharge: number;
  readonly evoMax: number;
}

export interface CombatHudSnapshot {
  readonly visible: boolean;
  readonly lifePhase: "alive" | "downed" | "eliminated" | "respawning";
  readonly health: number;
  readonly downedHealth: number;
  readonly bleedOutSec: number;
  readonly evoLevel: number;
  readonly evoCharge: number;
  readonly evoMax: number;
  readonly helmetLevel: number;
  readonly backpackLevel: number;
  readonly knockdownLevel: number;
  readonly activeSlot: "primary" | "secondary" | "holstered";
  readonly weapons: readonly [HudWeaponSlot | undefined, HudWeaponSlot | undefined];
  readonly ordnanceId: OrdnanceId | undefined;
  readonly ordnanceCount: number;
  readonly teammate: HudTeammateState | undefined;
  readonly aliveCombatants: number;
  readonly aliveSquads: number;
  readonly kills: number;
  readonly ringPhase: "pending" | "waiting" | "closing" | "final";
  readonly ringRound: number;
  readonly ringSec: number;
  readonly ringExposed: boolean;
}

export interface RoyaleCombatHudOptions {
  readonly world: World;
  readonly tables: TablesApi;
  readonly match: () => EntityId;
  readonly actor: () => EntityId;
  readonly step: () => number;
  readonly prompts: Prompts;
  readonly panels: PanelController;
  readonly commands?: RoyaleUiCommands;
  readonly adsToggle?: () => boolean;
}

/** Exact Apex-style Evo Shield tier palette: White / Blue / Purple / Red. */
export function evoShieldColor(level: number): Color {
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

function shortOpticLabel(optic: string): string {
  switch (optic) {
    case "optic-1x":
      return "1×";
    case "optic-2x":
      return "2×";
    case "optic-3x":
      return "3×";
    case "optic-4x-8x":
      return "4–8×";
    default:
      return "IRON";
  }
}

function shortOrdnanceLabel(id: OrdnanceId, prompts: Prompts): string {
  switch (id) {
    case "frag":
      return prompts.label("FRAG", "破片");
    case "cryo-arc":
      return prompts.label("CRYO", "电弧");
    case "thermite":
      return prompts.label("THERM", "铝热");
    default:
      return id;
  }
}

function ordnanceAccent(id: OrdnanceId | undefined): Color {
  switch (id) {
    case "frag":
      return gold;
    case "cryo-arc":
      return ice;
    case "thermite":
      return "#ff7c4c";
    default:
      return textMuted;
  }
}

function readEvoShield(
  world: World,
  tables: TablesApi,
  shieldEntity: EntityId,
): { readonly level: number; readonly charge: number; readonly max: number } {
  if (!shieldEntity || !world.isAlive(shieldEntity) || !world.has(shieldEntity, Shield)) {
    return { level: 0, charge: 0, max: 0 };
  }
  const sh = world.get(shieldEntity, Shield);
  const row = tables.tryGet(evo, sh.item);
  return { level: row?.level ?? 0, charge: sh.charge, max: row?.hp ?? 0 };
}

export function sampleCombatHud(
  world: World,
  tables: TablesApi,
  matchEntity: EntityId,
  actorEntity: EntityId,
  step: number,
): CombatHudSnapshot {
  const empty: CombatHudSnapshot = {
    visible: false,
    lifePhase: "eliminated",
    health: 0,
    downedHealth: 0,
    bleedOutSec: 0,
    evoLevel: 0,
    evoCharge: 0,
    evoMax: 0,
    helmetLevel: 0,
    backpackLevel: 0,
    knockdownLevel: 0,
    activeSlot: "holstered",
    weapons: [undefined, undefined],
    ordnanceId: undefined,
    ordnanceCount: 0,
    teammate: undefined,
    aliveCombatants: 0,
    aliveSquads: 0,
    kills: 0,
    ringPhase: "pending",
    ringRound: 0,
    ringSec: 0,
    ringExposed: false,
  };
  if (
    !matchEntity ||
    !world.isAlive(matchEntity) ||
    !world.has(matchEntity, Match) ||
    !actorEntity ||
    !world.isAlive(actorEntity) ||
    !world.has(actorEntity, Member) ||
    !world.has(actorEntity, Life)
  ) {
    return empty;
  }

  const matchComp = world.get(matchEntity, Match);
  if (matchComp.phase !== "carrier" && matchComp.phase !== "active") {
    return empty;
  }

  const localMember = world.get(actorEntity, Member);
  const localLife = world.get(actorEntity, Life);
  const squad = localMember.squad;
  if (
    squad &&
    world.isAlive(squad) &&
    world.has(squad, Squad) &&
    world.getField(squad, Squad, "status") !== "competing"
  ) {
    return empty;
  }
  // Hide local combat HUD when spectating partner (spectateRecap takes over cleanly)
  if (localMember.controller === "observer" || localLife.phase === "eliminated") {
    return empty;
  }

  let aliveCombatants = 0;
  const aliveSquadSet = new Set<EntityId>();
  let teammate: HudTeammateState | undefined;

  for (const entity of matchComp.roster) {
    if (!entity || !world.isAlive(entity) || !world.has(entity, Life)) continue;
    const phase = world.getField(entity, Life, "phase");
    if (phase === "alive" || phase === "downed") {
      aliveCombatants++;
      if (world.has(entity, Member)) {
        const sq = world.getField(entity, Member, "squad");
        if (sq) aliveSquadSet.add(sq);
      }
    }
    if (
      entity !== actorEntity &&
      !teammate &&
      world.has(entity, Member) &&
      world.getField(entity, Member, "squad") === squad
    ) {
      const mateMember = world.get(entity, Member);
      const mateLife = world.get(entity, Life);
      const mateEvo = world.has(entity, Inventory)
        ? readEvoShield(world, tables, world.getField(entity, Inventory, "evo"))
        : { level: 0, charge: 0, max: 0 };
      teammate = {
        actor: mateMember.actor,
        phase: mateLife.phase,
        health: mateLife.health,
        downedHealth: mateLife.downedHealth,
        bleedOutSec:
          mateLife.phase === "downed"
            ? Math.max(0, Math.ceil((mateLife.bleedOutAt - step) / 60))
            : 0,
        evoLevel: mateEvo.level,
        evoCharge: mateEvo.charge,
        evoMax: mateEvo.max,
      };
    }
  }

  let evoLevel = 0;
  let evoCharge = 0;
  let evoMax = 0;
  let helmetLevel = 0;
  let backpackLevel = 0;
  let knockdownLevel = 0;
  let activeSlot: "primary" | "secondary" | "holstered" = "holstered";
  let weapon0: HudWeaponSlot | undefined;
  let weapon1: HudWeaponSlot | undefined;
  let ordnanceId: OrdnanceId | undefined;
  let ordnanceCount = 0;

  if (world.has(actorEntity, Inventory)) {
    const kit = world.get(actorEntity, Inventory);
    activeSlot = kit.active;
    const ownEvo = readEvoShield(world, tables, kit.evo);
    evoLevel = ownEvo.level;
    evoCharge = ownEvo.charge;
    evoMax = ownEvo.max;
    helmetLevel = tables.tryGet(helmets, kit.helmet)?.level ?? 0;
    backpackLevel = tables.tryGet(backpacks, kit.backpack)?.level ?? 0;
    if (kit.knockdown && world.isAlive(kit.knockdown) && world.has(kit.knockdown, Shield)) {
      const kd = world.get(kit.knockdown, Shield);
      knockdownLevel = tables.tryGet(knockdown, kd.item)?.level ?? 0;
    }

    const readWeapon = (index: 0 | 1): HudWeaponSlot | undefined => {
      const gunEntity = kit.guns[index];
      if (!gunEntity || !world.isAlive(gunEntity) || !world.has(gunEntity, Weapon))
        return undefined;
      const gun = world.get(gunEntity, Weapon);
      const row = tables.tryGet(weapons, gun.gun);
      if (!row) return undefined;
      const stats = weaponStats(tables, gun);
      const slot = index === 0 ? "primary" : "secondary";
      return {
        index,
        slot,
        gunId: gun.gun,
        name: row.name,
        ammoFamily: row.ammo,
        loaded: gun.loaded,
        magazine: stats.magazine,
        reserve: reserves(kit, row.ammo),
        opticBadge: shortOpticLabel(gun.optic),
        active: kit.active === slot,
      };
    };
    weapon0 = readWeapon(0);
    weapon1 = readWeapon(1);

    const slots = capacity(tables, kit);
    for (let i = 0; i < slots; i++) {
      const item = kit.items[i]!;
      const q = kit.quantities[i]!;
      if (q <= 0 || !tables.has(ordnance, item)) continue;
      if (!ordnanceId) ordnanceId = item as OrdnanceId;
      if (item === ordnanceId) ordnanceCount += q;
    }
  }

  let ringPhase: CombatHudSnapshot["ringPhase"] = "pending";
  let ringRound = 0;
  let ringSec = 0;
  let ringExposed = false;
  if (world.has(matchEntity, Ring)) {
    const ring = world.get(matchEntity, Ring);
    ringPhase = ring.phase;
    ringRound = ring.round;
    ringSec =
      ring.phase === "waiting" || ring.phase === "closing"
        ? Math.max(0, Math.ceil((ring.until - step) / 60))
        : 0;
    if (world.has(actorEntity, Transform3D)) {
      const pos = world.get(actorEntity, Transform3D);
      ringExposed = exposed(ring, { x: pos.x, z: pos.z });
    }
  }

  return {
    visible: true,
    lifePhase: localLife.phase,
    health: localLife.health,
    downedHealth: localLife.downedHealth,
    bleedOutSec:
      localLife.phase === "downed" ? Math.max(0, Math.ceil((localLife.bleedOutAt - step) / 60)) : 0,
    evoLevel,
    evoCharge,
    evoMax,
    helmetLevel,
    backpackLevel,
    knockdownLevel,
    activeSlot,
    weapons: [weapon0, weapon1],
    ordnanceId,
    ordnanceCount,
    teammate,
    aliveCombatants,
    aliveSquads: aliveSquadSet.size,
    kills: localMember.kills,
    ringPhase,
    ringRound,
    ringSec,
    ringExposed,
  };
}

function evoBarSegments(
  getLevel: () => number,
  getCharge: () => number,
  getMax: () => number,
  barHeight: number,
  segmentWidth: number,
): UiChild {
  return Row(
    { gap: 3, align: "center" },
    [0, 1, 2, 3, 4].map((segIdx) => {
      const segMin = segIdx * 25;
      const unlocked = () => getMax() > segMin;
      const fillWidth = () => {
        if (!unlocked()) return 0;
        const frac = Math.max(0, Math.min(1, (getCharge() - segMin) / 25));
        return Math.round(frac * segmentWidth);
      };
      return Box(
        {
          width: segmentWidth,
          height: barHeight,
          radius: 1.5,
          overflow: "hidden",
          background: () => (unlocked() ? "#152b44" : "#0b1a2d"),
          opacity: () => (unlocked() ? 1 : 0.25),
        },
        Box({
          width: fillWidth,
          height: barHeight,
          background: () => evoShieldColor(getLevel()),
        }),
      );
    }),
  );
}

function telemetryStat(
  title: () => string,
  value: () => string,
  valueColor: Color | (() => Color),
): UiChild {
  return Row({ gap: 4, align: "center" }, [
    Text(title, {
      fontSize: 10,
      fontWeight: "bold",
      color: textMuted,
      textWrap: "none",
    }),
    Text(value, {
      fontSize: 14,
      fontWeight: "bold",
      tabularNumbers: true,
      color: valueColor,
      textWrap: "none",
    }),
  ]);
}

function gearTierBadge(prefix: string, getLevel: () => number): UiChild {
  return Box(
    {
      paddingX: 5,
      paddingY: 1,
      radius: 3,
      background: sunkenBg,
      borderWidth: 1,
      borderColor: () => (getLevel() > 0 ? tierColor(getLevel(), false) : "#3c546e"),
    },
    Text(() => `${prefix}${getLevel()}`, {
      fontSize: 10,
      fontWeight: "bold",
      tabularNumbers: true,
      color: () => (getLevel() > 0 ? tierColor(getLevel(), false) : "#6f879c"),
      textWrap: "none",
    }),
  );
}

function healthMeterBar(
  width: number,
  height: number,
  radius: number,
  getValue: () => number,
  getColor: () => Color,
): UiChild {
  return Box(
    { width, height, radius, overflow: "hidden", background: "#14273e" },
    Box({
      width: () => Math.round(Math.max(0, Math.min(1, getValue() / 100)) * width),
      height,
      background: getColor,
    }),
  );
}

/**
 * Apex-style in-match combat HUD:
 * - Top-right: Alive, Squads, Kills, and Ring Round/Countdown telemetry pill
 * - Bottom-left: Player HP + segmented Evo Shield (White/Blue/Purple/Red) + gear tier badges + Duos teammate card
 * - Bottom-right: Active & Secondary Weapon slots (ammo color, loaded/reserve, optic, holster) + Ordnance + control hints
 */
export function royaleCombatHud(options: RoyaleCombatHudOptions): UiChild {
  const { world, tables, match, actor, step, prompts, panels, commands, adsToggle } = options;
  const { label, touch } = prompts;
  const ui = useUi();

  const hud = pollStore(() => sampleCombatHud(world, tables, match(), actor(), step()));

  const showHud = () => hud.visible && panels.panel() === "play";

  // Top-right telemetry strip (respects mini-game capsule clearance)
  const topRightBar = Show(showHud, () =>
    Row(
      {
        position: "absolute",
        top: () => topRightClearance(ui.viewport(), 12, 12).top,
        right: () => topRightClearance(ui.viewport(), 12, 12).right,
        paddingX: 11,
        paddingY: 6,
        gap: 11,
        align: "center",
        radius: 6,
        background: "#071628e0",
        borderWidth: 1,
        borderColor: () => (hud.ringExposed ? crimson : subtleBorder),
        hit: "ignoreAll",
      },
      [
        telemetryStat(
          () => label("ALIVE", "存活"),
          () => String(hud.aliveCombatants),
          textPrimary,
        ),
        telemetryStat(
          () => label("SQUADS", "小队"),
          () => String(hud.aliveSquads),
          ice,
        ),
        telemetryStat(
          () => label("KILLS", "击杀"),
          () => String(hud.kills),
          () => (hud.kills > 0 ? gold : textPrimary),
        ),
        Box({ width: 1, height: 16, background: "#82b4d940" }),
        Row({ gap: 5, align: "center" }, [
          Text(
            () => {
              if (hud.ringExposed) return label("STORM", "毒圈");
              if (hud.ringPhase === "final") return label("FINAL", "终圈");
              if (hud.ringPhase === "closing") return `R${hud.ringRound}`;
              if (hud.ringPhase === "waiting") return `R${hud.ringRound}`;
              return label("DROP", "空降");
            },
            {
              fontSize: 11,
              fontWeight: "bold",
              color: () =>
                hud.ringExposed
                  ? crimson
                  : hud.ringPhase === "closing"
                    ? amber
                    : hud.ringPhase === "waiting"
                      ? ice
                      : gold,
              textWrap: "none",
            },
          ),
          Show(
            () => hud.ringPhase === "waiting" || hud.ringPhase === "closing",
            () =>
              Text(() => clock(hud.ringSec), {
                fontSize: 13,
                fontWeight: "bold",
                tabularNumbers: true,
                color: textPrimary,
                textWrap: "none",
              }),
          ),
        ]),
      ],
    ),
  );

  // Bottom-left: Duos teammate card + Player HP & segmented Evo Shield + gear badges
  const bottomLeftCluster = Show(showHud, () => {
    const HP_BAR_W = 222;
    const EVO_SEG_W = 42;
    const MATE_BAR_W = 196;
    const MATE_SEG_W = 36;
    return Column(
      {
        position: "absolute",
        left: () => ui.viewport().safeArea.left + 14,
        bottom: () => ui.viewport().safeArea.bottom + (touch() ? 78 : 14),
        gap: 6,
        align: "start",
        hit: "ignoreAll",
      },
      [
        // Duos Teammate Status Card
        Show(
          () => hud.teammate !== undefined,
          () =>
            Row(
              {
                width: 248,
                radius: 5,
                overflow: "hidden",
                background: "#071628d8",
                borderWidth: 1,
                borderColor: () =>
                  hud.teammate?.phase === "downed"
                    ? amber
                    : hud.teammate?.phase === "eliminated"
                      ? "#ff5c5c66"
                      : subtleBorder,
              },
              [
                Box({
                  width: 3,
                  height: "100%",
                  background: () =>
                    hud.teammate?.phase === "downed"
                      ? amber
                      : hud.teammate?.phase === "eliminated"
                        ? crimson
                        : ice,
                }),
                Column({ paddingX: 9, paddingY: 5, gap: 3, width: 243 }, [
                  Row({ width: "100%", justify: "between", align: "center" }, [
                    Text(
                      () =>
                        label(
                          `PARTNER #${hud.teammate?.actor ?? 0}`,
                          `队友 #${hud.teammate?.actor ?? 0}`,
                        ),
                      {
                        fontSize: 10,
                        fontWeight: "bold",
                        color: ice,
                        textWrap: "none",
                      },
                    ),
                    Text(
                      () => {
                        const m = hud.teammate;
                        if (!m) return "";
                        if (m.phase === "downed")
                          return label(`DOWNED ${m.bleedOutSec}s`, `倒地 ${m.bleedOutSec}s`);
                        if (m.phase === "eliminated") return label("ELIMINATED", "已淘汰");
                        if (m.phase === "respawning") return label("RESPAWN", "复活中");
                        return `${m.health} HP · ${m.evoCharge} SHD`;
                      },
                      {
                        fontSize: 10,
                        fontWeight: "bold",
                        tabularNumbers: true,
                        color: () =>
                          hud.teammate?.phase === "downed"
                            ? amber
                            : hud.teammate?.phase === "eliminated"
                              ? crimson
                              : textMuted,
                        textWrap: "none",
                      },
                    ),
                  ]),
                  evoBarSegments(
                    () => hud.teammate?.evoLevel ?? 0,
                    () => hud.teammate?.evoCharge ?? 0,
                    () => hud.teammate?.evoMax ?? 0,
                    4,
                    MATE_SEG_W,
                  ),
                  healthMeterBar(
                    MATE_BAR_W,
                    4,
                    1,
                    () => {
                      const m = hud.teammate;
                      if (!m) return 0;
                      return m.phase === "downed"
                        ? m.downedHealth
                        : m.phase === "alive"
                          ? m.health
                          : 0;
                    },
                    () =>
                      hud.teammate?.phase === "downed"
                        ? amber
                        : (hud.teammate?.health ?? 0) < 35
                          ? crimson
                          : "#e8f5ff",
                  ),
                ]),
              ],
            ),
        ),
        // Player Vitals Card (HP + Segmented Evo Shield + Helmet / Backpack / Knockdown tier icons)
        Row(
          {
            width: 248,
            radius: 6,
            overflow: "hidden",
            background: "#071628ea",
            borderWidth: 1,
            borderColor: () => (hud.lifePhase === "downed" ? crimson : "#89c2eb55"),
          },
          [
            Box({
              width: 4,
              height: "100%",
              background: () =>
                hud.lifePhase === "downed" ? crimson : evoShieldColor(hud.evoLevel),
            }),
            Column({ paddingX: 10, paddingY: 8, gap: 5, width: 242 }, [
              Row({ width: "100%", justify: "between", align: "center" }, [
                Row({ gap: 5, align: "center" }, [
                  gearTierBadge("H", () => hud.helmetLevel),
                  gearTierBadge("B", () => hud.backpackLevel),
                  gearTierBadge("K", () => hud.knockdownLevel),
                ]),
                Row({ gap: 6, align: "center" }, [
                  Text(
                    () =>
                      hud.lifePhase === "downed"
                        ? label(`DOWN ${hud.bleedOutSec}s`, `倒地 ${hud.bleedOutSec}s`)
                        : `${hud.evoCharge}`,
                    {
                      fontSize: 12,
                      fontWeight: "bold",
                      tabularNumbers: true,
                      color: () =>
                        hud.lifePhase === "downed" ? crimson : evoShieldColor(hud.evoLevel),
                      textWrap: "none",
                    },
                  ),
                  Text(() => `${hud.lifePhase === "downed" ? hud.downedHealth : hud.health}`, {
                    fontSize: 14,
                    fontWeight: "bold",
                    tabularNumbers: true,
                    color: () =>
                      hud.lifePhase === "downed" || hud.health < 35 ? crimson : textPrimary,
                    textWrap: "none",
                  }),
                ]),
              ]),
              // Segmented Evo Shield bar (25 HP per cell)
              evoBarSegments(
                () => hud.evoLevel,
                () => hud.evoCharge,
                () => hud.evoMax,
                8,
                EVO_SEG_W,
              ),
              // Player HP bar
              healthMeterBar(
                HP_BAR_W,
                10,
                2,
                () => (hud.lifePhase === "downed" ? hud.downedHealth : hud.health),
                () => (hud.lifePhase === "downed" ? amber : hud.health < 35 ? crimson : "#f2f9ff"),
              ),
            ]),
          ],
        ),
      ],
    );
  });

  // Weapon card helper
  function weaponSlotCard(index: 0 | 1): UiChild {
    const slotKey = index === 0 ? "primary" : "secondary";
    const getWeapon = () => hud.weapons[index];
    const isActive = () => hud.activeSlot === slotKey && getWeapon() !== undefined;
    return Column(
      {
        role: "button",
        focusable: false,
        label: () => {
          const w = getWeapon();
          return w ? `${slotKey}: ${w.name}` : `${slotKey}: Empty`;
        },
        width: 136,
        height: 62,
        paddingX: 9,
        paddingY: 6,
        gap: 3,
        justify: "between",
        radius: 6,
        background: () => (isActive() ? "#0b223aeb" : "#061424d4"),
        borderWidth: () => (isActive() ? 1.5 : 1),
        borderColor: () => {
          const w = getWeapon();
          if (!w) return "#364f6955";
          return isActive() ? ammoColor(w.ammoFamily) : subtleBorder;
        },
        onPress: () => {
          if (getWeapon()) commands?.drawWeapon?.(slotKey);
        },
      },
      [
        Row({ width: "100%", justify: "between", align: "center" }, [
          Row({ gap: 4, align: "center" }, [
            Text(`[${index + 1}]`, {
              fontSize: 10,
              fontWeight: "bold",
              color: () => (isActive() ? lime : textMuted),
              textWrap: "none",
            }),
            Text(() => getWeapon()?.name ?? label("Empty", "空槽"), {
              fontSize: 12,
              fontWeight: "bold",
              color: () => (getWeapon() ? textPrimary : "#69829a"),
              textWrap: "none",
              textOverflow: "ellipsis",
            }),
          ]),
          Show(
            () => getWeapon() !== undefined,
            () =>
              Box(
                {
                  paddingX: 4,
                  paddingY: 1,
                  radius: 3,
                  background: sunkenBg,
                },
                Text(() => getWeapon()?.opticBadge ?? "", {
                  fontSize: 9,
                  fontWeight: "bold",
                  color: ice,
                  textWrap: "none",
                }),
              ),
          ),
        ]),
        Row({ width: "100%", justify: "between", align: "end" }, [
          Row({ gap: 5, align: "center" }, [
            Box({
              width: 4,
              height: 16,
              radius: 1,
              background: () => {
                const w = getWeapon();
                return w ? ammoColor(w.ammoFamily) : "#34495e";
              },
            }),
            Text(
              () => {
                const w = getWeapon();
                return w ? String(w.loaded) : "--";
              },
              {
                fontSize: 19,
                fontWeight: "bold",
                tabularNumbers: true,
                color: () => {
                  const w = getWeapon();
                  if (!w) return "#5b738b";
                  return w.loaded === 0
                    ? crimson
                    : w.loaded <= Math.ceil(w.magazine * 0.25)
                      ? amber
                      : textPrimary;
                },
                textWrap: "none",
              },
            ),
          ]),
          Text(
            () => {
              const w = getWeapon();
              return w ? `/ ${w.reserve}` : "";
            },
            {
              fontSize: 12,
              fontWeight: "bold",
              tabularNumbers: true,
              color: () => {
                const w = getWeapon();
                return w && w.reserve === 0 ? crimson : textMuted;
              },
              textWrap: "none",
            },
          ),
        ]),
      ],
    );
  }

  // Bottom-right: Holster indicator + Ordnance badge + Primary/Secondary Weapon slots + Control hints
  const bottomRightCluster = Show(showHud, () =>
    Column(
      {
        position: "absolute",
        right: () => ui.viewport().safeArea.right + 14,
        bottom: () =>
          ui.viewport().safeArea.bottom +
          (touch() ? Math.ceil(164 / Math.max(0.5, ui.viewport().scale)) + 8 : 14),
        gap: 5,
        align: "end",
      },
      [
        // Holstered indicator pill
        Show(
          () =>
            hud.activeSlot === "holstered" &&
            (hud.weapons[0] !== undefined || hud.weapons[1] !== undefined),
          () =>
            Box(
              {
                paddingX: 8,
                paddingY: 2,
                radius: 4,
                background: cardBg,
                borderWidth: 1,
                borderColor: "#89c2eb66",
                hit: "ignoreAll",
              },
              Text(() => label("[3] HOLSTERED", "[3] 收枪疾跑"), {
                fontSize: 10,
                fontWeight: "bold",
                color: ice,
                textWrap: "none",
              }),
            ),
        ),
        Row({ gap: 6, align: "end" }, [
          // Active Ordnance badge
          Column(
            {
              width: 64,
              height: 62,
              paddingX: 6,
              paddingY: 6,
              justify: "between",
              align: "center",
              radius: 6,
              background: "#071628dc",
              borderWidth: 1,
              borderColor: () => (hud.ordnanceId ? ordnanceAccent(hud.ordnanceId) : "#364f6955"),
              opacity: () => (hud.ordnanceId ? 1 : 0.55),
              hit: "ignoreAll",
            },
            [
              Row({ width: "100%", justify: "between", align: "center" }, [
                Text("[4]", {
                  fontSize: 9,
                  fontWeight: "bold",
                  color: lime,
                  textWrap: "none",
                }),
                Text(() => (hud.ordnanceCount > 0 ? `×${hud.ordnanceCount}` : "0"), {
                  fontSize: 11,
                  fontWeight: "bold",
                  tabularNumbers: true,
                  color: textPrimary,
                  textWrap: "none",
                }),
              ]),
              Text(
                () =>
                  hud.ordnanceId
                    ? shortOrdnanceLabel(hud.ordnanceId, prompts)
                    : label("ORD", "投掷"),
                {
                  fontSize: 11,
                  fontWeight: "bold",
                  color: () => ordnanceAccent(hud.ordnanceId),
                  textWrap: "none",
                },
              ),
            ],
          ),
          weaponSlotCard(0),
          weaponSlotCard(1),
        ]),
        // Crisp compact control hints (desktop/gamepad)
        Show(
          () => !touch(),
          () =>
            Box(
              {
                paddingX: 8,
                paddingY: 3,
                radius: 4,
                background: "#051120c2",
                hit: "ignoreAll",
              },
              Text(
                () =>
                  label(
                    "C Slide · Tab Pack · M Map · RMB ADS",
                    "C 滑铲 · Tab 背包 · M 地图 · 右键开镜",
                  ) + (adsToggle?.() ? label(" (Toggle)", " (切换)") : ""),
                {
                  fontSize: 11,
                  color: textMuted,
                  textWrap: "none",
                },
              ),
            ),
        ),
      ],
    ),
  );

  return [topRightBar, bottomLeftCluster, bottomRightCluster];
}
