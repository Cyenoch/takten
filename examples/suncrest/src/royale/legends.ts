import type { AssetPath } from "@takten/assets";
import { signal, type Color } from "@takten/ui";

export type LegendId = "ranger" | "warden" | "kestrel" | "bastion";
export type LegendRole = "assault" | "support" | "recon" | "skirmisher";

export interface LegendAbility {
  readonly titleEn: string;
  readonly titleCn: string;
  readonly descEn: string;
  readonly descCn: string;
}

export interface LegendSpec {
  readonly id: LegendId;
  readonly name: string;
  readonly cnName: string;
  readonly callsign: string;
  readonly cnCallsign: string;
  readonly role: LegendRole;
  readonly roleEn: string;
  readonly roleCn: string;
  readonly accent: Color;
  readonly accentNumber: number;
  readonly model: AssetPath<"model3d">;
  readonly portrait: AssetPath<"texture">;
  readonly signatureWeapon: string;
  readonly signatureWeaponCn: string;
  readonly passive: LegendAbility;
  readonly tactical: LegendAbility;
  readonly ultimate: LegendAbility;
}

export const LEGENDS: readonly LegendSpec[] = [
  {
    id: "ranger",
    name: "RANGER",
    cnName: "游侠",
    callsign: "VANGUARD BREACHER",
    cnCallsign: "先锋突击兵",
    role: "assault",
    roleEn: "ASSAULT",
    roleCn: "突击",
    accent: "#ff7a33",
    accentNumber: 0xffff7a33,
    model: "ranger.voxel",
    portrait: "legend-ranger.png",
    signatureWeapon: "Relay Assault Carbine",
    signatureWeaponCn: "中继突击卡宾",
    passive: {
      titleEn: "Tactical Pack Grid",
      titleCn: "战术背包统筹",
      descEn: "Manages 8–16 slot backpack stacks, ammo reserves & weapon mods.",
      descCn: "8–16 格战术背包管理、弹药储备与武器配件装配。",
    },
    tactical: {
      titleEn: "Slide-Jump & Tap-Strafe",
      titleCn: "滑铲跳与TS身法",
      descEn: "High-momentum crouch-slide jumps & WheelUp/W air lurch turns.",
      descCn: "高速滑铲跳跃衔接滚轮/W空中急转身法突破。",
    },
    ultimate: {
      titleEn: "Dual-Reticle OTS Assault",
      titleCn: "越肩双准星突击",
      descEn: "Q shoulder swap, Shift 4×/8× optic toggle & 3-holster sprint.",
      descCn: "支持 Q 左右切肩、Shift 切换倍镜与 3 键收枪疾跑。",
    },
  },
  {
    id: "warden",
    name: "WARDEN",
    cnName: "守望者",
    callsign: "COMBAT MEDIC",
    cnCallsign: "战地医疗官",
    role: "support",
    roleEn: "SUPPORT",
    roleCn: "支援",
    accent: "#3be3c4",
    accentNumber: 0xff3be3c4,
    model: "warden.voxel",
    portrait: "legend-warden.png",
    signatureWeapon: "Sentry Heavy Rifle",
    signatureWeaponCn: "哨兵重型步枪",
    passive: {
      titleEn: "Evo Shield & Quick-Heal",
      titleCn: "进化护甲与快疗",
      descEn: "Tracks damage-upgraded Evo Shield tiers & 4/H quick-heal selection.",
      descCn: "累计伤害升级进化护甲，支持 4/H 智能快捷治疗。",
    },
    tactical: {
      titleEn: "5-Sector Heal Wheel",
      titleCn: "五向医疗轮盘",
      descEn: "V radial selector across Cell, Battery, Syringe, Medkit & Phoenix.",
      descCn: "按 V 呼出五向医疗轮盘，快速切换大小电与医疗箱。",
    },
    ultimate: {
      titleEn: "Revive & Beacon Respawn",
      titleCn: "战地救援与信标召回",
      descEn: "300-step downed revive & 360-step death-box respawn (Hold E).",
      descCn: "长按 E 完成 5 秒倒地拉起或 6 秒战利品箱信标召回。",
    },
  },
  {
    id: "kestrel",
    name: "KESTREL",
    cnName: "隼眼",
    callsign: "RIDGE OVERWATCH",
    cnCallsign: "山脊侦察手",
    role: "recon",
    roleEn: "RECON",
    roleCn: "侦察",
    accent: "#ffb43b",
    accentNumber: 0xffffb43b,
    model: "kestrel.voxel",
    portrait: "legend-kestrel.png",
    signatureWeapon: "Crest Marksman",
    signatureWeaponCn: "冠羽精确射手步枪",
    passive: {
      titleEn: "Topographic Ring Map",
      titleCn: "地形等高与缩圈判读",
      descEn: "Full Hydro Basin elevation contour map (M) & next-ring bearing.",
      descCn: "按 M 查看水库高地等高线全图与下一安全区航向。",
    },
    tactical: {
      titleEn: "3D Tactical Ping",
      titleCn: "三维战术标点",
      descEn: "F / Middle Mouse marks terrain, compounds & enemy sightlines.",
      descCn: "按 F 或鼠标中键在三维战场实时标记地形与敌情。",
    },
    ultimate: {
      titleEn: "Variable Optic Overwatch",
      titleCn: "高倍光学架枪压制",
      descEn: "Long-range ballistics with Shift 4×/8× zoom & muzzle cover check.",
      descCn: "远距离弹道配合 Shift 4×/8× 变倍与枪口遮挡提示。",
    },
  },
  {
    id: "bastion",
    name: "BASTION",
    cnName: "堡垒",
    callsign: "KINETIC SKIRMISHER",
    cnCallsign: "机动游击手",
    role: "skirmisher",
    roleEn: "SKIRMISHER",
    roleCn: "游击",
    accent: "#4fa8ff",
    accentNumber: 0xff4fa8ff,
    model: "bastion.voxel",
    portrait: "legend-bastion.png",
    signatureWeapon: "Flurry Kinetic SMG",
    signatureWeaponCn: "疾风冲锋枪",
    passive: {
      titleEn: "Wall-Climb & Mantle",
      titleCn: "墙体攀爬与翻越",
      descEn: "Space-hold vertical wall climb & smooth ledge mantle into cover.",
      descCn: "长按空格垂直攀墙并流畅翻越屋顶与高台掩体。",
    },
    tactical: {
      titleEn: "Rapid Swap & Box Loot",
      titleCn: "疾速切枪与舔包换甲",
      descEn: "Instant 1/2/3 weapon swap & 16-slot death-box armor looting (E).",
      descCn: "1/2/3 键瞬时切枪收枪，E 键快速搜刮战利品箱。",
    },
    ultimate: {
      titleEn: "Ordnance Breach",
      titleCn: "战术投掷破点",
      descEn: "Quick-throw Frag, Cryo-Arc & Thermite grenades (G) on push.",
      descCn: "G 键投掷破片手雷、冰弧弹与铝热剂压制掩体。",
    },
  },
] as const;

const BY_ID = new Map<LegendId, LegendSpec>(LEGENDS.map((l) => [l.id, l]));

const CALLSIGN_PREFIXES = [
  "VANGUARD",
  "KESTREL",
  "VALKYR",
  "TALON",
  "WARDEN",
  "SPECTRE",
  "RAVEN",
  "DRIFT",
  "NOMAD",
  "VECTOR",
  "STRIDER",
  "SENTINEL",
  "CREST",
  "AEGIS",
  "FALCON",
  "SOLSTICE",
] as const;

export type SelectionStage = "lobby" | "selecting" | "locked";

export const selectedLegend = signal<LegendId>("ranger");
export const selectionStage = signal<SelectionStage>("lobby");

export function selectLegend(id: LegendId): void {
  if (BY_ID.has(id)) selectedLegend.set(id);
}

export function setSelectionStage(stage: SelectionStage): void {
  selectionStage.set(stage);
}

export function legendById(id: LegendId | string | undefined): LegendSpec {
  return (id && BY_ID.get(id as LegendId)) || LEGENDS[0]!;
}

/** Deterministic Legend assignment for any roster slot; local hero honors `selectedLegend`. */
export function legendForSlot(slot: number, isHero: boolean): LegendSpec {
  if (isHero) return legendById(selectedLegend.peek());
  const others = LEGENDS.filter((l) => l.id !== selectedLegend.peek());
  return others[Math.abs(slot) % others.length] ?? LEGENDS[1]!;
}

/** Maps an actor ID deterministically to a crisp tactical callsign (never raw `#26`). */
export function actorCallsign(actor: number, localActor?: number): string {
  if (actor <= 0) return "OPERATOR";
  if (localActor !== undefined && actor === localActor) {
    return legendById(selectedLegend.peek()).name;
  }
  const idx = Math.abs(actor);
  const prefix = CALLSIGN_PREFIXES[idx % CALLSIGN_PREFIXES.length]!;
  const num = String((idx % 99) + 1).padStart(2, "0");
  return `${prefix}-${num}`;
}
