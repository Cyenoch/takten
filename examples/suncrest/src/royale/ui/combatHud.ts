import {
  attachments,
  backpacks,
  evo,
  helmets,
  knockdown,
  ordnance,
  weapons,
} from "@project/tables";
import type { App } from "@takten/core";
import type { EntityId, World } from "@takten/ecs";
import { detHypot } from "@takten/math";
import type { TablesApi } from "@takten/tables";
import { Transform3D } from "@takten/transform";
import {
  Box,
  Column,
  For,
  Image,
  Row,
  Show,
  Text,
  Vector,
  onCleanup,
  pollStore,
  signal,
  useUi,
  type Color,
  type UiChild,
  type UiNode,
} from "@takten/ui";
import { reserves } from "../arsenal";
import { weaponStats } from "../attachments";
import { Motion, OperatorView } from "../control";
import { Outcome } from "../events";
import { capacity } from "../inventory";
import { Inventory, Shield, Weapon } from "../items";
import { actorCallsign, legendById, legendForSlot, selectedLegend } from "../legends";
import { Life, Match, Member, Ring, Squad } from "../match";
import { exposed } from "../storm";
import {
  GEAR_ICONS,
  chamferFramePath,
  hexBadgePath,
  slantedPlatePath,
  weaponIconForRole,
} from "./icons";
import {
  amber,
  ammoColor,
  clock,
  createPlacedTransform,
  crimson,
  ember,
  gold,
  ice,
  lime,
  placeTransform,
  setConcealed,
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
  readonly role: "assault" | "smg" | "shotgun" | "marksman" | "sniper";
  readonly ammoFamily: AmmoId;
  readonly loaded: number;
  readonly magazine: number;
  readonly reserve: number;
  readonly opticBadge: string;
  readonly attachmentLevels: readonly [number, number, number, number];
  readonly active: boolean;
}

export interface HudTeammateState {
  readonly actor: number;
  readonly slot: number;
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
  readonly damage: number;
  readonly ringPhase: "pending" | "waiting" | "closing" | "final";
  readonly ringRound: number;
  readonly ringSec: number;
  readonly ringExposed: boolean;
  readonly skydivePhase: "none" | "descending" | "braking";
}

export interface KillfeedEntry {
  readonly id: string;
  readonly actor: number;
  readonly target: number;
  readonly kind: "knock" | "elimination";
  readonly weapon: string;
  readonly weaponRole: "assault" | "smg" | "shotgun" | "marksman" | "sniper" | undefined;
  readonly expiresAt: number;
}

export interface RoyaleCombatHudOptions {
  readonly app?: App;
  readonly world: World;
  readonly tables: TablesApi;
  readonly match: () => EntityId;
  readonly actor: () => EntityId;
  readonly step: () => number;
  readonly prompts: Prompts;
  readonly panels: PanelController;
  readonly commands?: RoyaleUiCommands;
  readonly adsToggle?: () => boolean;
  readonly activeSlotOverride?: () => "primary" | "secondary" | "holstered" | undefined;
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
      return ember;
    default:
      return textMuted;
  }
}

function ordnanceIconPath(id: OrdnanceId | undefined) {
  switch (id) {
    case "cryo-arc":
      return "ui-icon-cryo.png" as const;
    case "thermite":
      return "ui-icon-thermite.png" as const;
    default:
      return "ui-icon-ordnance.png" as const;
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
    damage: 0,
    ringPhase: "pending",
    ringRound: 0,
    ringSec: 0,
    ringExposed: false,
    skydivePhase: "none",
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
        slot: mateMember.slot,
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

    const partLevel = (id: string) =>
      id === "none" ? 0 : (tables.tryGet(attachments, id)?.level ?? 0);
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
        role: row.role,
        ammoFamily: row.ammo,
        loaded: gun.loaded,
        magazine: stats.magazine,
        reserve: reserves(kit, row.ammo),
        opticBadge: shortOpticLabel(gun.optic),
        attachmentLevels: [
          partLevel(gun.optic),
          partLevel(gun.magazine),
          partLevel(gun.barrel),
          partLevel(gun.stock !== "none" ? gun.stock : gun.bolt),
        ],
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

  const motionPhase = world.has(actorEntity, Motion)
    ? world.getField(actorEntity, Motion, "phase")
    : "walking";
  const skydivePhase: CombatHudSnapshot["skydivePhase"] =
    motionPhase === "descending" || motionPhase === "braking" ? motionPhase : "none";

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
    damage: localMember.damage,
    ringPhase,
    ringRound,
    ringSec,
    ringExposed,
    skydivePhase,
  };
}

function keycapBadge(text: string | (() => string), accent: Color = textPrimary): UiChild {
  return Box(
    {
      minWidth: 18,
      height: 16,
      paddingX: 4,
      align: "center",
      justify: "center",
      background: "#0d131ce8",
      borderWidth: 1,
      borderColor: "#ffffff38",
    },
    Text(text, {
      fontSize: 9,
      fontWeight: "bold",
      color: accent,
      textWrap: "none",
    }),
  );
}

function chamferPlate(
  width: number,
  height: number,
  cut: number,
  source: string,
  borderColor: number | (() => number) = 0x28ffffff,
): UiChild[] {
  const path = chamferFramePath(width, height, cut);
  return [
    Vector({
      position: "absolute",
      left: 0,
      top: 0,
      width: 0,
      height: 0,
      color: 0xe60c121b,
      shape: { kind: "path", d: path },
      source: `${source}-bg`,
    }),
    Vector({
      position: "absolute",
      left: 0,
      top: 0,
      width: 0,
      height: 0,
      color: borderColor,
      strokeWidth: 1,
      shape: { kind: "path", d: path },
      source: `${source}-bevel`,
    }),
  ];
}

function telemetryStat(
  title: () => string,
  value: () => string,
  valueColor: Color | (() => Color),
): UiChild {
  return Row({ gap: 5, align: "baseline" }, [
    Text(title, {
      fontSize: 9,
      fontWeight: "bold",
      color: textMuted,
      letterSpacing: 0.9,
      textWrap: "none",
    }),
    Text(value, {
      fontSize: 15,
      fontWeight: "bold",
      tabularNumbers: true,
      color: valueColor,
      textWrap: "none",
    }),
  ]);
}

function gearIconBadge(
  icon: (typeof GEAR_ICONS)[keyof typeof GEAR_ICONS],
  getLevel: () => number,
  isEvo = false,
): UiChild {
  return Box(
    {
      width: 21,
      height: 20,
      align: "center",
      justify: "center",
      background: "#0b1017cc",
      borderWidth: 1,
      borderColor: () => (getLevel() > 0 ? tierColor(getLevel(), isEvo) : "#ffffff24"),
      opacity: () => (getLevel() > 0 ? 1 : 0.42),
    },
    Image({
      src: icon,
      fit: "contain",
      width: 14,
      height: 14,
      color: () => (getLevel() > 0 ? tierColor(getLevel(), isEvo) : "#7f94aa"),
    }),
  );
}

const COMPASS_WIDTH = 360;
const COMPASS_PX_PER_DEG = 2.4;
const COMPASS_TICKS: readonly {
  readonly deg: number;
  readonly label: string;
  readonly major: boolean;
}[] = [
  { deg: 0, label: "N", major: true },
  { deg: 15, label: "15", major: false },
  { deg: 30, label: "30", major: false },
  { deg: 45, label: "NE", major: true },
  { deg: 60, label: "60", major: false },
  { deg: 75, label: "75", major: false },
  { deg: 90, label: "E", major: true },
  { deg: 105, label: "105", major: false },
  { deg: 120, label: "120", major: false },
  { deg: 135, label: "SE", major: true },
  { deg: 150, label: "150", major: false },
  { deg: 165, label: "165", major: false },
  { deg: 180, label: "S", major: true },
  { deg: 195, label: "195", major: false },
  { deg: 210, label: "210", major: false },
  { deg: 225, label: "SW", major: true },
  { deg: 240, label: "240", major: false },
  { deg: 255, label: "255", major: false },
  { deg: 270, label: "W", major: true },
  { deg: 285, label: "285", major: false },
  { deg: 300, label: "300", major: false },
  { deg: 315, label: "NW", major: true },
  { deg: 330, label: "330", major: false },
  { deg: 345, label: "345", major: false },
];

const COMPASS_DIAMOND_PATH = "M 0 -5 L 5 0 L 0 5 L -5 0 Z";
const TACTICAL_CHEVRON_PATH =
  "M 12 4.5 L 18 10.5 L 15 10.5 L 12 7.5 L 9 10.5 L 6 10.5 Z " +
  "M 12 10.5 L 17.5 16.5 L 14.5 16.5 L 12 13.5 L 9.5 16.5 L 6.5 16.5 Z";
const SKYDIVE_RULER_LEFT_PATH =
  "M 16 0 L 18 0 L 18 144 L 16 144 Z " +
  "M 6 0 L 18 0 L 18 1.5 L 6 1.5 Z " +
  "M 10 18 L 18 18 L 18 19 L 10 19 Z " +
  "M 6 36 L 18 36 L 18 37.5 L 6 37.5 Z " +
  "M 10 54 L 18 54 L 18 55 L 10 55 Z " +
  "M 6 72 L 18 72 L 18 73.5 L 6 73.5 Z " +
  "M 10 90 L 18 90 L 18 91 L 10 91 Z " +
  "M 6 108 L 18 108 L 18 109.5 L 6 109.5 Z " +
  "M 10 126 L 18 126 L 18 127 L 10 127 Z " +
  "M 6 143 L 18 143 L 18 144.5 L 6 144.5 Z";
const SKYDIVE_RULER_RIGHT_PATH =
  "M 0 0 L 2 0 L 2 144 L 0 144 Z " +
  "M 0 0 L 12 0 L 12 1.5 L 0 1.5 Z " +
  "M 0 18 L 8 18 L 8 19 L 0 19 Z " +
  "M 0 36 L 12 36 L 12 37.5 L 0 37.5 Z " +
  "M 0 54 L 8 54 L 8 55 L 0 55 Z " +
  "M 0 72 L 12 72 L 12 73.5 L 0 73.5 Z " +
  "M 0 90 L 8 90 L 8 91 L 0 91 Z " +
  "M 0 108 L 12 108 L 12 109.5 L 0 109.5 Z " +
  "M 0 126 L 8 126 L 8 127 L 0 127 Z " +
  "M 0 143 L 12 143 L 12 144.5 L 0 144.5 Z";
const SKYDIVE_NEEDLE_RIGHT_PATH = "M 0 0 L -7 -4.5 L -7 4.5 Z";
const SKYDIVE_NEEDLE_LEFT_PATH = "M 0 0 L 7 -4.5 L 7 4.5 Z";

/**
 * Apex-style in-match combat HUD:
 * - Top-Center: Borderless floating degree compass + Ring-closing sweeping alert banner
 * - Top-Right: Chamfered obsidian telemetry bar (ALIVE / SQUADS / KILLS / DMG) + animated Killfeed
 * - Bottom-Left: Chamfered Legend plate (segmented Evo Shield + white Health + damage drain trail + gear micro-icons)
 *   + slanted Tactical ability tile (`Q`)
 * - Bottom-Right: Slanted Ordnance tile (`G`) + chamfered Weapon Loadout plate + `1`/`2` slot tabs
 */
export function royaleCombatHud(options: RoyaleCombatHudOptions): UiChild {
  const { app, world, tables, match, actor, step, prompts, panels, commands, activeSlotOverride } =
    options;
  const { label, touch } = prompts;
  const ui = useUi();

  const hud = pollStore(() => sampleCombatHud(world, tables, match(), actor(), step()));
  const killfeed = signal<readonly KillfeedEntry[]>([]);
  const eliminationToast = signal<KillfeedEntry | undefined>(undefined);
  const currentLegend = () => legendById(selectedLegend());

  if (app) {
    onCleanup(
      app.onceEvent(
        Outcome,
        (e) => [e.match, e.actor, e.life, e.generation, e.sequence, e.kind, e.target].join("/"),
        (e) => {
          if (e.kind !== "knock" && e.kind !== "elimination") return;
          const gunRow = e.weapon !== "none" ? tables.tryGet(weapons, e.weapon) : undefined;
          const entry: KillfeedEntry = {
            id: `${e.match}:${e.step}:${e.actor}:${e.target}:${e.kind}`,
            actor: e.actor,
            target: e.target,
            kind: e.kind,
            weapon: gunRow ? gunRow.name : label("FINISHER", "淘汰"),
            weaponRole: gunRow?.role,
            expiresAt: ui.time + 4.5,
          };
          killfeed.update((prev) => [entry, ...prev.filter((p) => p.id !== entry.id)].slice(0, 4));
          if (e.actor === localActorId()) {
            eliminationToast.set({ ...entry, expiresAt: ui.time + 2.4 });
          }
        },
      ),
    );
    onCleanup(
      app.onTimelineSeek(() => {
        killfeed.set([]);
        eliminationToast.set(undefined);
      }),
    );
    onCleanup(
      ui.onFrame(() => {
        const now = ui.time;
        const current = killfeed.peek();
        if (current.some((entry) => entry.expiresAt <= now)) {
          killfeed.set(current.filter((entry) => entry.expiresAt > now));
        }
        const activeToast = eliminationToast.peek();
        if (activeToast && activeToast.expiresAt <= now) {
          eliminationToast.set(undefined);
        }
      }),
    );
  }

  const showHud = () => hud.visible && panels.panel() === "play";
  const showSkydive = () => showHud() && hud.skydivePhase !== "none";
  const localActorId = () =>
    actor() && world.isAlive(actor()) && world.has(actor(), Member)
      ? world.getField(actor(), Member, "actor")
      : 0;

  // Top-Center Floating Compass (borderless over sky, zero dark box!)
  const headingDisplay = signal("0");
  let lastHeadingDeg = -1;
  interface CompassTickItem {
    readonly tick: (typeof COMPASS_TICKS)[number];
    readonly tf: ReturnType<typeof createPlacedTransform>;
    readonly node: UiNode;
  }
  let activeCompassTicks: CompassTickItem[] = [];

  // Animated HP / Evo damage drain trail & shield-crack flash refs (0 layout churn via paint-only reveal/opacity!)
  const EVO_SEG_W = 36;
  const HP_BAR_W = 192;
  const evoSegTrails: (UiNode | undefined)[] = [
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
  ];
  const evoSegFills: (UiNode | undefined)[] = [
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
  ];
  let hpFillNode: UiNode | undefined;
  let hpTrailNode: UiNode | undefined;
  let shieldCrackFlashNode: UiNode | undefined;
  let weaponPlateNode: UiNode | undefined;
  let altNeedleNode: UiNode | undefined;
  let spdNeedleNode: UiNode | undefined;
  const altNeedleTf = createPlacedTransform();
  const spdNeedleTf = createPlacedTransform();
  const skydiveAltText = signal("200m");
  const skydiveSpdText = signal("24m/s");
  let lastAltStr = "200m";
  let lastSpdStr = "24m/s";

  let trailHp = 100;
  let trailEvo = 0;
  let prevEvo = 0;
  let prevHp = 100;
  let lastFrameTime = 0;
  let shieldCrackUntil = 0;
  let lastWeaponKey = "";

  onCleanup(
    ui.onPlace(() => {
      const entity = actor();
      const visible = showHud();
      const now = ui.time;
      const dt = lastFrameTime > 0 ? Math.max(0, Math.min(0.1, now - lastFrameTime)) : 1 / 60;
      lastFrameTime = now;

      // Update Top-Center Compass ticks smoothly
      if (visible && entity && world.isAlive(entity)) {
        const yawRad = world.has(entity, OperatorView)
          ? world.getField(entity, OperatorView, "heading")
          : world.has(entity, Motion)
            ? world.getField(entity, Motion, "yaw")
            : 0;
        const rawDeg = ((((-yawRad * 180) / Math.PI) % 360) + 360) % 360;
        const rounded = Math.round(rawDeg) % 360;
        if (rounded !== lastHeadingDeg) {
          lastHeadingDeg = rounded;
          headingDisplay.set(String(rounded).padStart(3, "0"));
        }
        const halfW = COMPASS_WIDTH * 0.5;
        for (const item of activeCompassTicks) {
          if (item.node.disposed) continue;
          let delta = item.tick.deg - rawDeg;
          if (delta > 180) delta -= 360;
          if (delta < -180) delta += 360;
          const px = halfW + delta * COMPASS_PX_PER_DEG;
          const distFrac = Math.abs(px - halfW) / halfW;
          if (distFrac > 0.96) {
            setConcealed(item.node, true);
          } else {
            setConcealed(item.node, false);
            const alpha = Math.max(0.2, Math.min(1, (1 - distFrac) * 2.6));
            placeTransform(item.node, item.tf, px - 14, 2, 0, 1, alpha);
          }
        }
      }

      // Smooth HP & Evo Shield damage drain trails + shield-crack flash + weapon swap pop
      if (visible) {
        const curHp = hud.lifePhase === "downed" ? hud.downedHealth : hud.health;
        const curEvo = hud.evoCharge;
        if (curHp < prevHp) {
          trailHp = Math.max(trailHp, prevHp);
        } else if (curHp > trailHp) {
          trailHp = curHp;
        } else if (trailHp > curHp) {
          trailHp = Math.max(curHp, trailHp - dt * 52);
        }
        prevHp = curHp;

        if (prevEvo > 0 && curEvo <= 0) {
          shieldCrackUntil = now + 0.34;
        }
        if (curEvo < prevEvo) {
          trailEvo = Math.max(trailEvo, prevEvo);
        } else if (curEvo > trailEvo) {
          trailEvo = curEvo;
        } else if (trailEvo > curEvo) {
          trailEvo = Math.max(curEvo, trailEvo - dt * 65);
        }
        prevEvo = curEvo;

        if (hpFillNode && !hpFillNode.disposed) {
          hpFillNode.animate({ reveal: Math.max(0, Math.min(1, curHp / 100)) }, "none");
        }
        if (hpTrailNode && !hpTrailNode.disposed) {
          hpTrailNode.animate({ reveal: Math.max(0, Math.min(1, trailHp / 100)) }, "none");
        }
        for (let i = 0; i < 5; i++) {
          const segMin = i * 25;
          const unlocked = hud.evoMax > segMin;
          const fillFrac = unlocked ? Math.max(0, Math.min(1, (curEvo - segMin) / 25)) : 0;
          const trailFrac = unlocked ? Math.max(0, Math.min(1, (trailEvo - segMin) / 25)) : 0;
          const fillNode = evoSegFills[i];
          const trailNode = evoSegTrails[i];
          if (fillNode && !fillNode.disposed) fillNode.animate({ reveal: fillFrac }, "none");
          if (trailNode && !trailNode.disposed) trailNode.animate({ reveal: trailFrac }, "none");
        }
        if (shieldCrackFlashNode && !shieldCrackFlashNode.disposed) {
          const crackRem = shieldCrackUntil - now;
          if (crackRem > 0) {
            setConcealed(shieldCrackFlashNode, false);
            shieldCrackFlashNode.animate(
              { opacity: Math.min(0.85, (crackRem / 0.34) * 0.85) },
              "none",
            );
          } else {
            setConcealed(shieldCrackFlashNode, true);
          }
        }

        const effectiveSlot = activeSlotOverride?.() ?? hud.activeSlot;
        const activeW =
          effectiveSlot === "primary"
            ? hud.weapons[0]
            : effectiveSlot === "secondary"
              ? hud.weapons[1]
              : undefined;
        const wKey = `${effectiveSlot}:${activeW?.gunId ?? "none"}`;
        if (wKey !== lastWeaponKey) {
          const hadPrev = lastWeaponKey !== "";
          lastWeaponKey = wKey;
          if (hadPrev && weaponPlateNode && !weaponPlateNode.disposed) {
            weaponPlateNode.animate(
              { y: [10, 0], scale: [0.94, 1], opacity: [0.5, 1] },
              { duration: 0.14, ease: "cubicOut" },
            );
          }
        }
      }

      // Skydive ALT & SPD telemetry gauge updates (paint-only needle placement + tabular signals)
      if (showSkydive() && entity && world.isAlive(entity)) {
        const pos = world.has(entity, Transform3D) ? world.get(entity, Transform3D) : undefined;
        const motion = world.has(entity, Motion) ? world.get(entity, Motion) : undefined;
        const alt = pos ? Math.max(0, Math.round(pos.y)) : 0;
        const dive = motion ? Math.max(0, Math.min(1, motion.pitch / 32767)) : 0;
        const horiz = motion ? detHypot(motion.travelX, motion.travelZ) : 0;
        const estVert = motion?.phase === "braking" ? 8 : 14 + 24 * dive;
        const spd =
          motion?.phase === "braking" && horiz > 0.1
            ? Math.round(detHypot(horiz, estVert))
            : Math.round(
                horiz > 0.1 ? detHypot(horiz, estVert) : detHypot(19 + 13 * dive, estVert),
              );
        const altStr = `${alt}m`;
        const spdStr = `${spd}m/s`;
        if (altStr !== lastAltStr) {
          lastAltStr = altStr;
          skydiveAltText.set(altStr);
        }
        if (spdStr !== lastSpdStr) {
          lastSpdStr = spdStr;
          skydiveSpdText.set(spdStr);
        }
        const altY = Math.max(0, Math.min(144, (1 - Math.min(1, alt / 220)) * 144));
        const spdY = Math.max(0, Math.min(144, (1 - Math.min(1, spd / 55)) * 144));
        if (altNeedleNode && !altNeedleNode.disposed) {
          placeTransform(altNeedleNode, altNeedleTf, 6, altY);
        }
        if (spdNeedleNode && !spdNeedleNode.disposed) {
          placeTransform(spdNeedleNode, spdNeedleTf, 12, spdY);
        }
      }
    }),
  );

  const topCenterCompass = Show(showHud, () => {
    const ticks: CompassTickItem[] = COMPASS_TICKS.map((tick) => {
      const tf = createPlacedTransform();
      const node = Column(
        {
          position: "absolute",
          left: 0,
          top: 0,
          width: 28,
          align: "center",
          gap: 2,
          hit: "ignoreAll",
        },
        [
          Box({
            width: tick.major ? 2 : 1.5,
            height: tick.major ? 8 : 5,
            background: tick.deg === 0 ? "#ff7248" : tick.major ? "#ffffff" : "#e6eef8",
          }),
          Text(tick.label, {
            fontSize: tick.major ? 12 : 10,
            fontWeight: "bold",
            color: tick.deg === 0 ? "#ff7248" : tick.major ? "#ffffff" : "#e6eef8",
            textOutline: { color: "#050910cc", width: 1 },
            textShadow: { color: "#000000e8", x: 0, y: 1 },
            textWrap: "none",
          }),
        ],
      );
      return { tick, tf, node };
    });
    activeCompassTicks = ticks;
    onCleanup(() => {
      if (activeCompassTicks === ticks) activeCompassTicks = [];
    });

    return Column(
      {
        position: "absolute",
        left: () => ui.viewport().width / 2 - COMPASS_WIDTH / 2,
        top: () => ui.viewport().safeArea.top + 8,
        width: COMPASS_WIDTH,
        align: "center",
        gap: 4,
        hit: "ignoreAll",
      },
      [
        Box(
          {
            width: COMPASS_WIDTH,
            height: 26,
            overflow: "hidden",
            hit: "ignoreAll",
          },
          [
            ...ticks.map((t) => t.node),
            Vector({
              position: "absolute",
              left: COMPASS_WIDTH / 2,
              top: 5,
              width: 0,
              height: 0,
              color: 0xf4f7fb,
              shape: { kind: "path", d: COMPASS_DIAMOND_PATH },
              source: "compass-azimuth-diamond",
            }),
          ],
        ),
        Text(headingDisplay, {
          fontSize: 11,
          fontWeight: "bold",
          tabularNumbers: true,
          color: textPrimary,
          textShadow: { color: "#000000d4", x: 0, y: 1 },
          textWrap: "none",
        }),
        // Sweeping Ring-closing alert banner (reveal: 0 -> 1)
        Show(
          () => hud.ringPhase === "closing" || hud.ringExposed,
          () =>
            Box(
              {
                width: 264,
                height: 28,
                align: "center",
                justify: "center",
                marginTop: 2,
                enter: {
                  reveal: 0,
                  opacity: 0,
                  transition: { duration: 0.24, ease: "cubicOut" },
                },
                exit: { opacity: 0, transition: "fast" },
              },
              [
                Vector({
                  position: "absolute",
                  left: 0,
                  top: 0,
                  width: 0,
                  height: 0,
                  color: () => (hud.ringExposed ? 0xde8e1b18 : 0xdc26140c),
                  shape: { kind: "path", d: chamferFramePath(264, 28, 8) },
                  source: "ring-alert-bg",
                }),
                Vector({
                  position: "absolute",
                  left: 0,
                  top: 0,
                  width: 0,
                  height: 0,
                  color: () => (hud.ringExposed ? 0xffff4e56 : 0xffe86028),
                  strokeWidth: 1,
                  shape: { kind: "path", d: chamferFramePath(264, 28, 8) },
                  source: "ring-alert-border",
                }),
                Row({ gap: 8, align: "center" }, [
                  Text(
                    () =>
                      hud.ringExposed
                        ? label("OUTSIDE RING", "处于毒圈外")
                        : label(`RING ${hud.ringRound} CLOSING`, `第 ${hud.ringRound} 圈正在收缩`),
                    {
                      fontSize: 11,
                      fontWeight: "bold",
                      italic: true,
                      letterSpacing: 1.1,
                      color: () => (hud.ringExposed ? "#ffd6d6" : "#ff9b6a"),
                      textWrap: "none",
                    },
                  ),
                  Show(
                    () => hud.ringPhase === "closing",
                    () =>
                      Text(() => clock(hud.ringSec), {
                        fontSize: 12,
                        fontWeight: "bold",
                        tabularNumbers: true,
                        color: textPrimary,
                        textWrap: "none",
                      }),
                  ),
                ]),
              ],
            ),
        ),
      ],
    );
  });

  // Top-right chamfered telemetry bar + animated killfeed
  const topRightCluster = Show(showHud, () => {
    const BAR_W = 292;
    const BAR_H = 34;
    return Column(
      {
        position: "absolute",
        top: () => topRightClearance(ui.viewport(), 14, 14).top,
        right: () => topRightClearance(ui.viewport(), 14, 14).right,
        gap: 6,
        align: "end",
        hit: "ignoreAll",
      },
      [
        Box(
          {
            width: BAR_W,
            height: BAR_H,
            align: "center",
            justify: "center",
            paddingX: 12,
          },
          [
            ...chamferPlate(BAR_W, BAR_H, 9, "telemetry-bar", () =>
              hud.ringExposed ? 0xb8ff4e56 : 0x28ffffff,
            ),
            Row({ width: "100%", justify: "between", align: "center", gap: 10 }, [
              telemetryStat(
                () => label("SQUADS", "小队"),
                () => String(hud.aliveSquads),
                ice,
              ),
              telemetryStat(
                () => label("ALIVE", "存活"),
                () => String(hud.aliveCombatants),
                textPrimary,
              ),
              telemetryStat(
                () => label("KILLS", "击杀"),
                () => String(hud.kills),
                () => (hud.kills > 0 ? gold : textPrimary),
              ),
              telemetryStat(
                () => label("DMG", "伤害"),
                () => String(hud.damage),
                () => (hud.damage > 0 ? lime : textMuted),
              ),
            ]),
          ],
        ),
        // Animated 4-line Killfeed
        Column(
          { gap: 4, align: "end" },
          For(
            killfeed,
            (item) =>
              Row(
                {
                  paddingX: 10,
                  paddingY: 4,
                  gap: 6,
                  align: "center",
                  background: {
                    kind: "linear",
                    angle: 180,
                    stops: [
                      { at: 0, color: "#121821e0" },
                      { at: 1, color: "#080c12ee" },
                    ],
                  },
                  borderWidth: 1,
                  borderColor: () =>
                    item().actor === localActorId()
                      ? "#f6c64470"
                      : item().kind === "elimination"
                        ? "#e8442a66"
                        : "#ffffff24",
                  enter: {
                    x: 32,
                    scale: 0.94,
                    opacity: 0,
                    transition: { duration: 0.16, ease: "cubicOut" },
                  },
                  exit: {
                    opacity: 0,
                    x: 16,
                    transition: { duration: 0.12, ease: "quadOut" },
                  },
                },
                [
                  Text(() => actorCallsign(item().actor, localActorId()), {
                    fontSize: 11,
                    fontWeight: "bold",
                    tabularNumbers: true,
                    color: () => (item().actor === localActorId() ? gold : ice),
                    textWrap: "none",
                  }),
                  Show(
                    () => item().weaponRole !== undefined,
                    () =>
                      Image({
                        src: () => weaponIconForRole(item().weaponRole!),
                        fit: "contain",
                        width: 24,
                        height: 12,
                        color: 0xe6f2ff,
                      }),
                  ),
                  Text(
                    () =>
                      item().kind === "elimination"
                        ? label("ELIM", "淘汰")
                        : label("KNOCK", "击倒"),
                    {
                      fontSize: 9,
                      fontWeight: "bold",
                      color: () => (item().kind === "elimination" ? crimson : amber),
                      textWrap: "none",
                    },
                  ),
                  Text(() => actorCallsign(item().target, localActorId()), {
                    fontSize: 11,
                    fontWeight: "bold",
                    tabularNumbers: true,
                    color: crimson,
                    textWrap: "none",
                  }),
                ],
              ),
            { by: (entry) => entry.id, animate: true },
          ),
        ),
      ],
    );
  });

  // Bottom-Left: Duos partner plate + 45° chamfered Player Plate + slanted Tactical tile (`Q`)
  const bottomLeftCluster = Show(showHud, () => {
    const PLATE_W = 272;
    const PLATE_H = 74;
    const MATE_W = 244;
    const MATE_H = 46;
    const MATE_BAR_W = 166;
    const MATE_SEG_W = 31;

    return [
      Column(
        {
          position: "absolute",
          left: () => ui.viewport().safeArea.left + 14,
          bottom: () => ui.viewport().safeArea.bottom + (touch() ? 78 : 14),
          gap: 6,
          align: "start",
          hit: "ignoreAll",
        },
        [
          // Duos Teammate Plate
          Show(
            () => hud.teammate !== undefined,
            () => {
              const mateLegend = () => legendForSlot(hud.teammate?.slot ?? 1, false);
              return Box(
                {
                  width: MATE_W,
                  height: MATE_H,
                  paddingX: 10,
                  paddingY: 5,
                },
                [
                  ...chamferPlate(MATE_W, MATE_H, 10, "teammate-plate", () =>
                    hud.teammate?.phase === "downed"
                      ? 0xc8ff9d3b
                      : hud.teammate?.phase === "eliminated"
                        ? 0x80ff4e56
                        : 0x28ffffff,
                  ),
                  Row({ width: "100%", height: "100%", gap: 8, align: "center" }, [
                    Box(
                      {
                        width: 32,
                        height: 32,
                        overflow: "hidden",
                        background: "#070b10",
                        borderWidth: 1,
                        borderColor: () => mateLegend().accent,
                        shrink: 0,
                      },
                      Image({
                        src: () => mateLegend().portrait,
                        fit: "cover",
                        width: "100%",
                        height: "100%",
                      }),
                    ),
                    Column({ gap: 3, grow: 1 }, [
                      Row({ width: "100%", justify: "between", align: "center" }, [
                        Text(
                          () =>
                            `${label(mateLegend().name, mateLegend().cnName)} · ${actorCallsign(hud.teammate?.actor ?? 0, localActorId())}`,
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
                            return `${m.health} · ${m.evoCharge}`;
                          },
                          {
                            fontSize: 9,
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
                      Row(
                        { gap: 2.5, align: "center" },
                        [0, 1, 2, 3, 4].map((segIdx) => {
                          const segMin = segIdx * 25;
                          const unlocked = () => (hud.teammate?.evoMax ?? 0) > segMin;
                          return Box(
                            {
                              width: MATE_SEG_W,
                              height: 4,
                              overflow: "hidden",
                              background: () => (unlocked() ? "#182230" : "#0c121a"),
                              opacity: () => (unlocked() ? 1 : 0.25),
                            },
                            Box({
                              width: () => {
                                if (!unlocked()) return 0;
                                const frac = Math.max(
                                  0,
                                  Math.min(1, ((hud.teammate?.evoCharge ?? 0) - segMin) / 25),
                                );
                                return Math.round(frac * MATE_SEG_W);
                              },
                              height: 4,
                              background: () => evoShieldColor(hud.teammate?.evoLevel ?? 0),
                            }),
                          );
                        }),
                      ),
                      Box(
                        { width: MATE_BAR_W, height: 4, overflow: "hidden", background: "#141e2b" },
                        Box({
                          width: () => {
                            const m = hud.teammate;
                            const val = !m
                              ? 0
                              : m.phase === "downed"
                                ? m.downedHealth
                                : m.phase === "alive"
                                  ? m.health
                                  : 0;
                            return Math.round(Math.max(0, Math.min(1, val / 100)) * MATE_BAR_W);
                          },
                          height: 4,
                          background: () =>
                            hud.teammate?.phase === "downed"
                              ? amber
                              : (hud.teammate?.health ?? 0) < 35
                                ? crimson
                                : "#f4f7fb",
                        }),
                      ),
                    ]),
                  ]),
                ],
              );
            },
          ),
          // Primary 45° Chamfered Player Plate
          Box(
            {
              width: PLATE_W,
              height: PLATE_H,
              paddingX: 10,
              paddingY: 7,
            },
            [
              ...chamferPlate(PLATE_W, PLATE_H, 14, "player-plate", () =>
                hud.lifePhase === "downed" ? 0xd8ff4e56 : 0x2cffffff,
              ),
              // Shield-crack flash overlay
              Vector({
                position: "absolute",
                left: 0,
                top: 0,
                width: 0,
                height: 0,
                color: 0xff57e2ff,
                shape: { kind: "path", d: chamferFramePath(PLATE_W, PLATE_H, 14) },
                opacity: 0,
                source: "shield-crack-flash",
                ref: (n) => {
                  shieldCrackFlashNode = n;
                },
              }),
              Row({ width: "100%", height: "100%", gap: 10, align: "center" }, [
                Column({ gap: 2, align: "center", shrink: 0 }, [
                  Box(
                    {
                      width: 46,
                      height: 46,
                      overflow: "hidden",
                      background: "#070b10",
                      borderWidth: 1,
                      borderColor: () => currentLegend().accent,
                    },
                    Image({
                      src: () => currentLegend().portrait,
                      fit: "cover",
                      width: "100%",
                      height: "100%",
                    }),
                  ),
                  Text(() => label(currentLegend().name, currentLegend().cnName), {
                    fontSize: 8,
                    fontWeight: "bold",
                    color: () => currentLegend().accent,
                    letterSpacing: 0.7,
                    textWrap: "none",
                  }),
                ]),
                Column({ gap: 4, grow: 1 }, [
                  Row({ width: "100%", justify: "between", align: "center" }, [
                    Row({ gap: 3, align: "center" }, [
                      gearIconBadge(GEAR_ICONS.helmet, () => hud.helmetLevel),
                      gearIconBadge(GEAR_ICONS.armor, () => hud.evoLevel, true),
                      gearIconBadge(GEAR_ICONS.knockdown, () => hud.knockdownLevel),
                      gearIconBadge(GEAR_ICONS.backpack, () => hud.backpackLevel),
                    ]),
                    Row({ gap: 4, align: "center" }, [
                      Text(
                        () =>
                          hud.lifePhase === "downed"
                            ? label(`DOWN ${hud.bleedOutSec}s`, `倒地 ${hud.bleedOutSec}s`)
                            : `${hud.evoCharge}`,
                        {
                          fontSize: 14,
                          fontWeight: "bold",
                          tabularNumbers: true,
                          color: () =>
                            hud.lifePhase === "downed"
                              ? crimson
                              : hud.evoLevel > 0
                                ? evoShieldColor(hud.evoLevel)
                                : "#b8c7d8",
                          textWrap: "none",
                        },
                      ),
                      Show(
                        () => hud.lifePhase !== "downed",
                        () =>
                          Text("/", {
                            fontSize: 12,
                            fontWeight: "bold",
                            color: "#ffffff44",
                            textWrap: "none",
                          }),
                      ),
                      Text(() => `${hud.lifePhase === "downed" ? hud.downedHealth : hud.health}`, {
                        fontSize: 14,
                        fontWeight: "bold",
                        tabularNumbers: true,
                        color: () =>
                          hud.lifePhase === "downed" || hud.health < 35 ? crimson : "#f4f7fb",
                        textWrap: "none",
                      }),
                    ]),
                  ]),
                  // 5-Segment Evo Shield bar with crisp segment dividers & animated drain trail
                  Row(
                    { gap: 3, align: "center" },
                    [0, 1, 2, 3, 4].map((segIdx) => {
                      const segMin = segIdx * 25;
                      const unlocked = () => hud.evoMax > segMin;
                      return Box(
                        {
                          width: EVO_SEG_W,
                          height: 7,
                          overflow: "hidden",
                          background: () => (unlocked() ? "#141d28" : "#080d14"),
                          borderWidth: 1,
                          borderColor: () =>
                            unlocked() && hud.evoCharge > segMin
                              ? evoShieldColor(hud.evoLevel)
                              : unlocked()
                                ? "#ffffff36"
                                : "#ffffff12",
                          opacity: () => (unlocked() ? 1 : 0.38),
                        },
                        [
                          Box({
                            position: "absolute",
                            left: 0,
                            top: 0,
                            width: EVO_SEG_W,
                            height: 7,
                            background: "#ffffffaa",
                            revealFrom: "left",
                            reveal: 0,
                            ref: (n) => {
                              evoSegTrails[segIdx] = n;
                            },
                          }),
                          Box({
                            position: "absolute",
                            left: 0,
                            top: 0,
                            width: EVO_SEG_W,
                            height: 7,
                            background: () => evoShieldColor(hud.evoLevel),
                            revealFrom: "left",
                            reveal: 0,
                            ref: (n) => {
                              evoSegFills[segIdx] = n;
                            },
                          }),
                        ],
                      );
                    }),
                  ),
                  // Continuous crisp white Health bar with animated white/crimson damage drain trail
                  Box(
                    {
                      width: HP_BAR_W,
                      height: 10,
                      overflow: "hidden",
                      background: "#131c28",
                    },
                    [
                      Box({
                        position: "absolute",
                        left: 0,
                        top: 0,
                        width: HP_BAR_W,
                        height: 10,
                        background: "#e8442acc",
                        revealFrom: "left",
                        reveal: 1,
                        ref: (n) => {
                          hpTrailNode = n;
                        },
                      }),
                      Box({
                        position: "absolute",
                        left: 0,
                        top: 0,
                        width: HP_BAR_W,
                        height: 10,
                        background: () =>
                          hud.lifePhase === "downed"
                            ? amber
                            : hud.health < 35
                              ? crimson
                              : "#f4f7fb",
                        revealFrom: "left",
                        reveal: 1,
                        ref: (n) => {
                          hpFillNode = n;
                        },
                      }),
                    ],
                  ),
                ]),
              ]),
            ],
          ),
        ],
      ),
      // Slanted Tactical Ability Tile (`Q`) right beside Heal + Wheel tiles
      Show(
        () => !touch(),
        () =>
          Column(
            {
              position: "absolute",
              left: () => ui.viewport().safeArea.left + 408,
              bottom: () => ui.viewport().safeArea.bottom + 14,
              gap: 3,
              align: "center",
              hit: "ignoreAll",
            },
            [
              Box(
                {
                  width: 54,
                  height: 44,
                  align: "center",
                  justify: "center",
                },
                [
                  Vector({
                    position: "absolute",
                    left: 0,
                    top: 0,
                    width: 0,
                    height: 0,
                    color: 0xeb0d131c,
                    shape: { kind: "path", d: slantedPlatePath(54, 44, 9) },
                    source: "tactical-tile-bg",
                  }),
                  Vector({
                    position: "absolute",
                    left: 0,
                    top: 0,
                    width: 0,
                    height: 0,
                    color: 0x38ffffff,
                    strokeWidth: 1,
                    shape: { kind: "path", d: slantedPlatePath(54, 44, 9) },
                    source: "tactical-tile-bevel",
                  }),
                  Box(
                    {
                      width: 24,
                      height: 24,
                      align: "center",
                      justify: "center",
                    },
                    [
                      Vector({
                        position: "absolute",
                        left: 0,
                        top: 0,
                        width: 0,
                        height: 0,
                        color: () => currentLegend().accentNumber,
                        shape: { kind: "path", d: hexBadgePath(24) },
                        source: "tactical-hex-emblem",
                      }),
                      Vector({
                        position: "absolute",
                        left: 0,
                        top: 0,
                        width: 0,
                        height: 0,
                        color: 0xff080d14,
                        shape: { kind: "path", d: TACTICAL_CHEVRON_PATH },
                        source: "tactical-chevron-glyph",
                      }),
                    ],
                  ),
                ],
              ),
              keycapBadge("Q", ice),
            ],
          ),
      ),
    ];
  });

  // Weapon slot tab helper (`1` / `2` slanted tabs docked under Weapon Plate)
  function weaponSlotTab(index: 0 | 1): UiChild {
    const slotKey = index === 0 ? "primary" : "secondary";
    const getWeapon = () => hud.weapons[index];
    const isActive = () =>
      (activeSlotOverride?.() ?? hud.activeSlot) === slotKey && getWeapon() !== undefined;
    const TAB_W = 135;
    const TAB_H = 24;

    return Box(
      {
        role: "button",
        focusable: false,
        label: () => {
          const w = getWeapon();
          return w ? `${slotKey}: ${w.name}` : `${slotKey}: Empty`;
        },
        width: TAB_W,
        height: TAB_H,
        paddingX: 10,
        align: "center",
        justify: "center",
        hoverStyle: { scale: 1.02 },
        onPress: () => {
          if (getWeapon()) commands?.drawWeapon?.(slotKey);
        },
      },
      [
        Vector({
          position: "absolute",
          left: 0,
          top: 0,
          width: 0,
          height: 0,
          color: () => (isActive() ? 0xeb172230 : 0xce090d14),
          shape: { kind: "path", d: slantedPlatePath(TAB_W, TAB_H, 7) },
          source: `weapon-tab-bg-${index}`,
        }),
        Vector({
          position: "absolute",
          left: 0,
          top: 0,
          width: 0,
          height: 0,
          color: () => {
            const w = getWeapon();
            if (!w) return 0x1effffff;
            return isActive() ? 0x80ffffff : 0x28ffffff;
          },
          strokeWidth: 1,
          shape: { kind: "path", d: slantedPlatePath(TAB_W, TAB_H, 7) },
          source: `weapon-tab-bevel-${index}`,
        }),
        Row({ width: "100%", justify: "between", align: "center", gap: 4 }, [
          Row({ gap: 5, align: "center", shrink: 1 }, [
            Box(
              {
                width: 14,
                height: 14,
                align: "center",
                justify: "center",
                background: () => (isActive() ? "#f4f7fb" : "#151f2b"),
              },
              Text(String(index + 1), {
                fontSize: 9,
                fontWeight: "bold",
                color: () => (isActive() ? "#080d14" : textMuted),
                textWrap: "none",
              }),
            ),
            Show(
              () => getWeapon() !== undefined,
              () =>
                Image({
                  src: () => weaponIconForRole(getWeapon()!.role),
                  fit: "contain",
                  width: 22,
                  height: 10,
                  color: () => (isActive() ? 0xf4f7fb : 0x8da0b5),
                }),
            ),
            Text(() => getWeapon()?.name ?? label("EMPTY", "空槽位"), {
              fontSize: 10,
              fontWeight: "bold",
              color: () => (isActive() ? textPrimary : getWeapon() ? textMuted : "#586b80"),
              textWrap: "none",
              textOverflow: "ellipsis",
            }),
          ]),
          Show(
            () => getWeapon() !== undefined,
            () =>
              Box({
                width: 6,
                height: 6,
                background: () => ammoColor(getWeapon()!.ammoFamily),
              }),
          ),
        ]),
      ],
    );
  }

  // Bottom-Right: Slanted Ordnance tile (`G`) + 45° Chamfered Active Weapon Plate + `1`/`2` tabs
  const bottomRightCluster = Show(showHud, () => {
    const WEAP_W = 274;
    const WEAP_H = 74;
    const effectiveSlot = () => activeSlotOverride?.() ?? hud.activeSlot;
    const activeWeapon = () => {
      const s = effectiveSlot();
      if (s === "primary") return hud.weapons[0];
      if (s === "secondary") return hud.weapons[1];
      return hud.weapons[0] ?? hud.weapons[1];
    };
    const isHolstered = () =>
      effectiveSlot() === "holstered" &&
      (hud.weapons[0] !== undefined || hud.weapons[1] !== undefined);

    return Column(
      {
        position: "absolute",
        right: () => ui.viewport().safeArea.right + 14,
        bottom: () =>
          ui.viewport().safeArea.bottom +
          (touch() ? Math.ceil(164 / Math.max(0.5, ui.viewport().scale)) + 8 : 14),
        gap: 4,
        align: "end",
      },
      [
        Show(isHolstered, () =>
          Box(
            {
              width: 146,
              height: 22,
              align: "center",
              justify: "center",
              hit: "ignoreAll",
            },
            [
              Vector({
                position: "absolute",
                left: 0,
                top: 0,
                width: 0,
                height: 0,
                color: 0xdc0c121b,
                shape: { kind: "path", d: slantedPlatePath(146, 22, 7) },
                source: "holstered-bg",
              }),
              Row({ gap: 6, align: "center" }, [
                keycapBadge("3", ice),
                Text(() => label("HOLSTERED", "收枪疾跑"), {
                  fontSize: 10,
                  fontWeight: "bold",
                  color: ice,
                  letterSpacing: 0.8,
                  textWrap: "none",
                }),
              ]),
            ],
          ),
        ),
        Row({ gap: 8, align: "end" }, [
          // Slanted Ordnance Tile (`54x44`) + separated `G` keycap aligned beside Weapon Plate
          Column({ gap: 3, align: "center", marginBottom: 14, hit: "ignoreAll" }, [
            Box(
              {
                width: 54,
                height: 44,
                align: "center",
                justify: "center",
              },
              [
                Vector({
                  position: "absolute",
                  left: 0,
                  top: 0,
                  width: 0,
                  height: 0,
                  color: 0xeb0d131c,
                  shape: { kind: "path", d: slantedPlatePath(54, 44, 9) },
                  source: "ordnance-tile-bg",
                }),
                Vector({
                  position: "absolute",
                  left: 0,
                  top: 0,
                  width: 0,
                  height: 0,
                  color: () => (hud.ordnanceId ? 0x58ffffff : 0x26ffffff),
                  strokeWidth: 1,
                  shape: { kind: "path", d: slantedPlatePath(54, 44, 9) },
                  source: "ordnance-tile-bevel",
                }),
                Image({
                  src: () => ordnanceIconPath(hud.ordnanceId),
                  fit: "contain",
                  width: 24,
                  height: 24,
                  opacity: () => (hud.ordnanceId ? 1 : 0.45),
                }),
                Text(() => (hud.ordnanceCount > 0 ? String(hud.ordnanceCount) : "0"), {
                  position: "absolute",
                  right: 10,
                  top: 3,
                  fontSize: 10,
                  fontWeight: "bold",
                  tabularNumbers: true,
                  color: () => (hud.ordnanceCount > 0 ? textPrimary : textMuted),
                  textShadow: { color: "#000000d8", x: 0, y: 1 },
                  textWrap: "none",
                }),
                Text(
                  () =>
                    hud.ordnanceId
                      ? shortOrdnanceLabel(hud.ordnanceId, prompts)
                      : label("ORD", "投掷"),
                  {
                    position: "absolute",
                    left: 8,
                    bottom: 2,
                    fontSize: 8,
                    fontWeight: "bold",
                    color: () => ordnanceAccent(hud.ordnanceId),
                    textWrap: "none",
                  },
                ),
              ],
            ),
            keycapBadge("G", gold),
          ]),
          // Active Weapon Plate + `1` / `2` tabs
          Column({ gap: 4, align: "end" }, [
            Box(
              {
                width: WEAP_W,
                height: WEAP_H,
                paddingX: 14,
                paddingY: 8,
                ref: (n) => {
                  weaponPlateNode = n;
                },
              },
              [
                ...chamferPlate(WEAP_W, WEAP_H, 14, "weapon-plate", () =>
                  isHolstered() ? 0x20ffffff : 0x30ffffff,
                ),
                Show(
                  () => activeWeapon() !== undefined,
                  () =>
                    Row({ width: "100%", height: "100%", justify: "between", align: "center" }, [
                      Column({ gap: 3, align: "start", justify: "center" }, [
                        Image({
                          src: () => weaponIconForRole(activeWeapon()!.role),
                          fit: "contain",
                          width: 158,
                          height: 46,
                          color: () => (isHolstered() ? 0x7a8ca0 : 0xf0f5fa),
                        }),
                        // Optic badge + 4 micro sharp attachment status pips + ammo swatch
                        Row({ gap: 4, align: "center" }, [
                          Box(
                            {
                              paddingX: 4,
                              paddingY: 1,
                              background: "#0d131ce0",
                              borderWidth: 1,
                              borderColor: "#ffffff24",
                            },
                            Text(() => activeWeapon()!.opticBadge, {
                              fontSize: 8,
                              fontWeight: "bold",
                              color: ice,
                              textWrap: "none",
                            }),
                          ),
                          Box({
                            width: 9,
                            height: 4,
                            background: () => ammoColor(activeWeapon()!.ammoFamily),
                          }),
                          ...[0, 1, 2, 3].map((pipIdx) =>
                            Box({
                              width: 10,
                              height: 4,
                              background: () => {
                                const lv = activeWeapon()?.attachmentLevels[pipIdx] ?? 0;
                                return lv > 0 ? tierColor(lv, false) : "#202c3b";
                              },
                            }),
                          ),
                        ]),
                      ]),
                      Column({ align: "end", justify: "center", gap: 0 }, [
                        Text(() => String(activeWeapon()!.loaded), {
                          fontSize: 28,
                          fontWeight: "bold",
                          tabularNumbers: true,
                          color: () => {
                            const w = activeWeapon()!;
                            return w.loaded === 0
                              ? crimson
                              : w.loaded <= Math.ceil(w.magazine * 0.25)
                                ? amber
                                : textPrimary;
                          },
                          textWrap: "none",
                        }),
                        Text(() => String(activeWeapon()!.reserve), {
                          fontSize: 13,
                          fontWeight: "bold",
                          tabularNumbers: true,
                          color: () =>
                            activeWeapon()!.reserve === 0
                              ? crimson
                              : ammoColor(activeWeapon()!.ammoFamily),
                          textWrap: "none",
                        }),
                      ]),
                    ]),
                  () =>
                    Row(
                      {
                        width: "100%",
                        height: "100%",
                        justify: "center",
                        align: "center",
                        gap: 10,
                      },
                      [
                        Image({
                          src: "ui-icon-rifle.png",
                          fit: "contain",
                          width: 72,
                          height: 26,
                          color: 0x526478,
                        }),
                        Text(() => label("UNARMED", "空手"), {
                          fontSize: 11,
                          fontWeight: "bold",
                          italic: true,
                          letterSpacing: 1.0,
                          color: "#5e7288",
                          textWrap: "none",
                        }),
                      ],
                    ),
                ),
              ],
            ),
            Row({ gap: 4, align: "center" }, [weaponSlotTab(0), weaponSlotTab(1)]),
          ]),
        ]),
      ],
    );
  });

  // Apex Skydive flanking ALT (m) / SPD (m/s) telemetry gauges + AIM + W prompt (conceals on landing)
  const skydiveOverlay = Show(showSkydive, () => {
    const PROMPT_W = 368;
    const PROMPT_H = 32;
    const BADGE_W = 74;
    const BADGE_H = 38;
    onCleanup(() => {
      altNeedleNode = undefined;
      spdNeedleNode = undefined;
    });

    return [
      // Left ALT (Altitude m) Gauge
      Row(
        {
          position: "absolute",
          left: () => Math.max(ui.viewport().safeArea.left + 20, ui.viewport().width / 2 - 252),
          top: () => ui.viewport().height * 0.36,
          gap: 6,
          align: "center",
          hit: "ignoreAll",
          enter: { x: -16, opacity: 0, transition: { duration: 0.16, ease: "cubicOut" } },
          exit: { opacity: 0, transition: "fast" },
        },
        [
          Box(
            {
              width: BADGE_W,
              height: BADGE_H,
              paddingX: 8,
              align: "end",
              justify: "center",
            },
            [
              ...chamferPlate(BADGE_W, BADGE_H, 7, "skydive-alt-badge", 0x38ffffff),
              Column({ align: "end", gap: 0 }, [
                Text(() => label("ALT", "高度"), {
                  width: 56,
                  textAlign: "end",
                  fontSize: 9,
                  fontWeight: "bold",
                  color: textMuted,
                  letterSpacing: 1.0,
                  textWrap: "none",
                }),
                Text(skydiveAltText, {
                  width: 56,
                  textAlign: "end",
                  fontSize: 15,
                  fontWeight: "bold",
                  tabularNumbers: true,
                  color: textPrimary,
                  textWrap: "none",
                }),
              ]),
            ],
          ),
          Box({ width: 20, height: 146, hit: "ignoreAll" }, [
            Vector({
              position: "absolute",
              left: 0,
              top: 0,
              width: 0,
              height: 0,
              color: 0x90f4f7fb,
              shape: { kind: "path", d: SKYDIVE_RULER_LEFT_PATH },
              source: "skydive-alt-ruler",
            }),
            Vector({
              position: "absolute",
              left: 0,
              top: 0,
              width: 0,
              height: 0,
              color: 0xff57e2ff,
              shape: { kind: "path", d: SKYDIVE_NEEDLE_RIGHT_PATH },
              source: "skydive-alt-needle",
              ref: (n) => {
                altNeedleNode = n;
              },
            }),
          ]),
        ],
      ),

      // Right SPD (Airspeed m/s) Gauge
      Row(
        {
          position: "absolute",
          right: () => Math.max(ui.viewport().safeArea.right + 20, ui.viewport().width / 2 - 252),
          top: () => ui.viewport().height * 0.36,
          gap: 6,
          align: "center",
          hit: "ignoreAll",
          enter: { x: 16, opacity: 0, transition: { duration: 0.16, ease: "cubicOut" } },
          exit: { opacity: 0, transition: "fast" },
        },
        [
          Box({ width: 20, height: 146, hit: "ignoreAll" }, [
            Vector({
              position: "absolute",
              left: 0,
              top: 0,
              width: 0,
              height: 0,
              color: 0x90f4f7fb,
              shape: { kind: "path", d: SKYDIVE_RULER_RIGHT_PATH },
              source: "skydive-spd-ruler",
            }),
            Vector({
              position: "absolute",
              left: 0,
              top: 0,
              width: 0,
              height: 0,
              color: 0xfff6c644,
              shape: { kind: "path", d: SKYDIVE_NEEDLE_LEFT_PATH },
              source: "skydive-spd-needle",
              ref: (n) => {
                spdNeedleNode = n;
              },
            }),
          ]),
          Box(
            {
              width: BADGE_W,
              height: BADGE_H,
              paddingX: 8,
              align: "start",
              justify: "center",
            },
            [
              ...chamferPlate(BADGE_W, BADGE_H, 7, "skydive-spd-badge", 0x38ffffff),
              Column({ align: "start", gap: 0 }, [
                Text(() => label("SPD", "空速"), {
                  width: 58,
                  textAlign: "start",
                  fontSize: 9,
                  fontWeight: "bold",
                  color: textMuted,
                  letterSpacing: 1.0,
                  textWrap: "none",
                }),
                Text(skydiveSpdText, {
                  width: 58,
                  textAlign: "start",
                  fontSize: 15,
                  fontWeight: "bold",
                  tabularNumbers: true,
                  color: () => (hud.skydivePhase === "braking" ? amber : ice),
                  textWrap: "none",
                }),
              ]),
            ],
          ),
        ],
      ),

      // Bottom-Center Apex Skydive Prompt (`AIM + W · GLIDE / DIVE   A/D · BANK`)
      Row(
        {
          position: "absolute",
          left: 0,
          right: 0,
          bottom: () =>
            ui.viewport().safeArea.bottom +
            (touch() ? Math.ceil(164 / Math.max(0.5, ui.viewport().scale)) + 16 : 98),
          justify: "center",
          align: "center",
          hit: "ignoreAll",
          enter: { y: 8, opacity: 0, transition: { duration: 0.14, ease: "cubicOut" } },
          exit: { opacity: 0, transition: "fast" },
        },
        Box(
          {
            width: PROMPT_W,
            height: PROMPT_H,
            paddingX: 14,
            align: "center",
            justify: "center",
          },
          [
            ...chamferPlate(PROMPT_W, PROMPT_H, 8, "skydive-prompt-plate", 0x30ffffff),
            Row({ gap: 8, align: "center" }, [
              keycapBadge("AIM + W", lime),
              Text(() => label("GLIDE / DIVE", "滑翔 / 俯冲"), {
                fontSize: 11,
                fontWeight: "bold",
                color: textPrimary,
                letterSpacing: 0.6,
                textWrap: "none",
              }),
              Text("·", { fontSize: 12, fontWeight: "bold", color: textMuted }),
              keycapBadge("A/D", ice),
              Text(() => label("BANK", "倾转转向"), {
                fontSize: 11,
                fontWeight: "bold",
                color: textPrimary,
                letterSpacing: 0.6,
                textWrap: "none",
              }),
            ]),
          ],
        ),
      ),
    ];
  });

  const eliminationToastOverlay = Show(showHud, () => {
    const TOAST_W = 296;
    const TOAST_H = 38;
    return Row(
      {
        position: "absolute",
        left: 0,
        right: 0,
        top: () => ui.viewport().height * 0.67,
        justify: "center",
        align: "center",
        hit: "ignoreAll",
      },
      For(
        () => {
          const t = eliminationToast();
          return t ? [t] : [];
        },
        (item) => {
          const isElim = () => item().kind === "elimination";
          return Box(
            {
              width: TOAST_W,
              height: TOAST_H,
              paddingX: 14,
              align: "center",
              justify: "center",
              enter: {
                scale: 1.16,
                y: 10,
                opacity: 0,
                transition: { duration: 0.16, ease: "cubicOut" },
              },
              exit: { opacity: 0, y: -6, transition: { duration: 0.12, ease: "quadOut" } },
            },
            [
              ...chamferPlate(TOAST_W, TOAST_H, 10, "elim-toast-plate", () =>
                isElim() ? 0xd8ff4e56 : 0xd8f6c644,
              ),
              Row({ gap: 8, align: "center" }, [
                Text(() => (isElim() ? label("ELIMINATED", "淘汰") : label("KNOCKED", "击倒")), {
                  fontSize: 11,
                  fontWeight: "bold",
                  italic: true,
                  letterSpacing: 1.1,
                  color: () => (isElim() ? crimson : gold),
                  textWrap: "none",
                }),
                Show(
                  () => item().weaponRole !== undefined,
                  () =>
                    Image({
                      src: () => weaponIconForRole(item().weaponRole!),
                      fit: "contain",
                      width: 28,
                      height: 13,
                      color: 0xf4f7fb,
                    }),
                ),
                Text(() => actorCallsign(item().target, localActorId()), {
                  fontSize: 12,
                  fontWeight: "bold",
                  tabularNumbers: true,
                  letterSpacing: 0.6,
                  color: textPrimary,
                  textWrap: "none",
                }),
              ]),
            ],
          );
        },
        { by: (entry) => entry.id, animate: true },
      ),
    );
  });

  return [
    topCenterCompass,
    topRightCluster,
    bottomLeftCluster,
    bottomRightCluster,
    skydiveOverlay,
    eliminationToastOverlay,
  ];
}
