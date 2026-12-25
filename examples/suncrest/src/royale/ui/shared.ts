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
import type { EntityId } from "@takten/ecs";
import type { Vec3 } from "@takten/math";
import type { TablesApi } from "@takten/tables";
import {
  Vector,
  signal,
  type Color,
  type HudPath,
  type LinearGradient,
  type Reactive,
  type Signal,
  type UiNode,
  type UiViewport,
} from "@takten/ui";
import { bindingLabel, type PadFamily } from "@takten/input";
import type { Kit, Operation } from "../inventory";

export { championGold, ember, lime, vermilion } from "../../theme";
export const ice = "#57e2ff";

export interface Prompts {
  label: (en: string, zh: string) => string;
  touch: () => boolean;
  pad: () => boolean;
  padFamily?: () => PadFamily;
}

export function padButton(prompts: Prompts, index: number): string {
  return bindingLabel(`pad:${index}`, { family: prompts.padFamily?.() ?? "xbox" });
}

/** Keeps top-right controls clear of mini-game host capsules reported in `viewport.occluded`. */
export function topRightClearance(
  viewport: UiViewport,
  baseTop: number,
  baseRight: number,
): { readonly top: number; readonly right: number } {
  let top = viewport.safeArea.top + baseTop;
  const right = viewport.safeArea.right + baseRight;
  for (const rect of viewport.occluded) {
    if (rect.x + rect.width > viewport.width * 0.5 && rect.y < viewport.height * 0.35) {
      top = Math.max(top, rect.y + rect.height + 8);
    }
  }
  return { top, right };
}

export function clock(seconds: number) {
  return Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0");
}

export const FULL_TURN = Math.PI * 2;
export const TOP_ANGLE = -Math.PI / 2;
export const VALLEY_SIZE = 512;
export const VALLEY_HALF = VALLEY_SIZE / 2;

export const gold = "#f6c644";
export const crimson = "#ff4040";
export const amber = "#ff9d3b";
export const vermilionBright = "#ff6238";
export const surfaceBg = "#0b1017e8";
export const cardBg = "#121821e0";
export const sunkenBg = "#070b10df";
export const subtleBorder = "#ffffff1c";
export const strongBorder = "#ffffff3a";
export const edgeBevel = 0x28ffffff;
export const edgeBevelStrong = 0x48ffffff;
export const textPrimary = "#f4f7fb";
export const textMuted = "#9db0c4";
export const textDim = "#627488";

export const glassDark: LinearGradient = {
  kind: "linear",
  angle: 180,
  stops: [
    { at: 0, color: "#121821e0" },
    { at: 1, color: "#080c12ee" },
  ],
};

export const glassHover: LinearGradient = {
  kind: "linear",
  angle: 180,
  stops: [
    { at: 0, color: "#1d2736eb" },
    { at: 1, color: "#0f151ff2" },
  ],
};

export const headerStrip: LinearGradient = {
  kind: "linear",
  angle: 180,
  stops: [
    { at: 0, color: "#070b10d8" },
    { at: 1, color: "#070b1018" },
  ],
};

export const scrimLeft: LinearGradient = {
  kind: "linear",
  angle: 90,
  stops: [
    { at: 0, color: "#05080cd8" },
    { at: 0.65, color: "#05080c70" },
    { at: 1, color: "#05080c00" },
  ],
};

export const scrimBottom: LinearGradient = {
  kind: "linear",
  angle: 0,
  stops: [
    { at: 0, color: "#05080cde" },
    { at: 0.7, color: "#05080c55" },
    { at: 1, color: "#05080c00" },
  ],
};

export const vermilionGradient: LinearGradient = {
  kind: "linear",
  angle: 135,
  stops: [
    { at: 0, color: "#e03c28" },
    { at: 1, color: "#ff6238" },
  ],
};

export const goldGradient: LinearGradient = {
  kind: "linear",
  angle: 135,
  stops: [
    { at: 0, color: "#cf931e" },
    { at: 1, color: "#f6c644" },
  ],
};

export type PanelOwnership = "play" | "captured" | "closing";
export type RoyalePanelKind =
  "play" | "pause" | "inventory" | "container" | "healWheel" | "map" | "recap" | "summary";

export type HealId = (typeof healing.ids)[number];
export type AmmoId = (typeof ammo.ids)[number];
export type OrdnanceId = (typeof ordnance.ids)[number];
export type AttachmentId = (typeof attachments.ids)[number];
export type WeaponId = (typeof weapons.ids)[number];

export interface LocalTacticalPing {
  readonly id: number;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly label: string;
  readonly createdAt: number;
}

export interface TransferFeedback {
  readonly ok: boolean;
  readonly reason?: string;
  readonly revision?: number;
  readonly sourceRevision?: number;
}

export interface RoyaleUiCommands {
  readonly transfer?: (
    operation: Operation,
    revision: number,
  ) => TransferFeedback | undefined | void;
  readonly drawWeapon?: (slot: Kit["active"]) => void;
  readonly useHeal?: (item: HealId, slot: number) => boolean | void;
  readonly cancelHeal?: () => void;
  readonly setAdsZoom?: (zoom: number) => void;
  readonly setAdsMode?: (mode: "hold" | "toggle") => void;
  readonly playAgain?: () => void;
  readonly returnToLobby?: () => void;
  readonly requestRecapPage?: (life: number, offset: number) => void;
  readonly placePing?: (at: Vec3, label?: string) => void;
  readonly clearPing?: () => void;
}

export interface RoyaleCueHooks {
  readonly onRecoveryProgress?: (
    kind: "reviving" | "recovering",
    active: boolean,
    progress: number,
  ) => void;
  readonly onRecoveryComplete?: (kind: "reviving" | "recovering", targetActor: number) => void;
  readonly onRecoveryCancel?: (kind: "reviving" | "recovering") => void;
  readonly onStormWarning?: (round: number, secondsLeft: number) => void;
  readonly onStormHum?: (distanceToEdge: number, exposed: boolean, active: boolean) => void;
  readonly onStormWall?: (
    centerX: number,
    centerZ: number,
    radius: number,
    phase: "pending" | "waiting" | "closing" | "final",
  ) => void;
  readonly onHitCue?: (
    kind: "hit" | "headshot" | "shield_break" | "evo_up",
    occurrence: string,
  ) => void;
}

export interface PanelController {
  readonly panel: Signal<RoyalePanelKind>;
  readonly ownership: Signal<PanelOwnership>;
  readonly container: Signal<EntityId | undefined>;
  readonly open: (kind: Exclude<RoyalePanelKind, "play">, containerEntity?: EntityId) => void;
  readonly toggle: (kind: Exclude<RoyalePanelKind, "play">, containerEntity?: EntityId) => void;
  readonly close: (heldTriggers?: number) => void;
  readonly advanceOwnership: (heldTriggers: number) => PanelOwnership;
  readonly isBlocking: () => boolean;
}

/**
 * Coordinates overlay open/close and input ownership so closing a panel transitions through
 * `"closing"` until fire/ADS triggers return to neutral, preventing leaked shots or ADS re-entry.
 */
export function createPanelController(): PanelController {
  const panel = signal<RoyalePanelKind>("play");
  const ownership = signal<PanelOwnership>("play");
  const container = signal<EntityId | undefined>(undefined);

  function open(kind: Exclude<RoyalePanelKind, "play">, containerEntity?: EntityId): void {
    container.set(kind === "container" ? containerEntity : undefined);
    panel.set(kind);
    ownership.set("captured");
  }

  function close(heldTriggers?: number): void {
    if (panel.peek() === "play" && ownership.peek() === "play") return;
    panel.set("play");
    container.set(undefined);
    ownership.set(heldTriggers === 0 ? "play" : "closing");
  }

  function toggle(kind: Exclude<RoyalePanelKind, "play">, containerEntity?: EntityId): void {
    if (panel.peek() === kind && (kind !== "container" || container.peek() === containerEntity)) {
      close();
      return;
    }
    open(kind, containerEntity);
  }

  function advanceOwnership(heldTriggers: number): PanelOwnership {
    if (panel.peek() !== "play") {
      if (ownership.peek() !== "captured") ownership.set("captured");
      return "captured";
    }
    if (ownership.peek() === "closing" && heldTriggers === 0) {
      ownership.set("play");
    }
    return ownership.peek();
  }

  return {
    panel,
    ownership,
    container,
    open,
    toggle,
    close,
    advanceOwnership,
    isBlocking: () => panel() !== "play",
  };
}

export interface PlacedTransform {
  x: number;
  y: number;
  rotate: number;
  scale: number;
  opacity: number;
}

export function createPlacedTransform(): PlacedTransform {
  return {
    x: Number.NaN,
    y: Number.NaN,
    rotate: Number.NaN,
    scale: Number.NaN,
    opacity: Number.NaN,
  };
}

/** Updates paint-only transform properties inside `ui.onPlace` with zero layout or signal churn. */
export function placeTransform(
  node: UiNode,
  state: PlacedTransform,
  x: number,
  y: number,
  rotate = 0,
  scale = 1,
  opacity?: number,
): void {
  const nextOpacity = opacity ?? 1;
  if (
    Math.abs(x - state.x) < 0.05 &&
    Math.abs(y - state.y) < 0.05 &&
    (rotate === 0 ? state.rotate === 0 : Math.abs(rotate - state.rotate) < 1e-3) &&
    Math.abs(scale - state.scale) < 1e-3 &&
    Math.abs(nextOpacity - state.opacity) < 1e-3
  ) {
    return;
  }
  state.x = x;
  state.y = y;
  state.rotate = rotate;
  state.scale = scale;
  state.opacity = nextOpacity;
  if (opacity !== undefined) {
    node.animate({ x, y, rotate, scale, opacity: nextOpacity }, "none");
  } else {
    node.animate({ x, y, rotate, scale }, "none");
  }
}

export function setConcealed(node: UiNode, concealed: boolean): void {
  if (node.concealed === concealed) return;
  node.concealed = concealed;
  node.paintDirty = true;
}

export function overlayVector(
  color: Reactive<number>,
  shape: Reactive<HudPath>,
  source?: string,
): UiNode {
  return Vector({
    position: "absolute",
    left: 0,
    top: 0,
    width: 0,
    height: 0,
    color,
    shape,
    source,
  });
}

export function safeBounds(
  viewport: UiViewport,
  margin = 12,
): {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly width: number;
  readonly height: number;
} {
  const topRight = topRightClearance(viewport, margin, margin);
  const left = viewport.safeArea.left + margin;
  const top = Math.max(viewport.safeArea.top + margin, topRight.top);
  const right = viewport.safeArea.right + margin;
  const bottom = viewport.safeArea.bottom + margin;
  return {
    left,
    top,
    right,
    bottom,
    width: Math.max(0, viewport.width - left - right),
    height: Math.max(0, viewport.height - top - bottom),
  };
}

export function tierColor(level: number, isEvo = false): Color {
  if (isEvo && level >= 5) return crimson;
  switch (level) {
    case 1:
      return "#d8e2eb";
    case 2:
      return "#3ea4ff";
    case 3:
      return "#b264ff";
    case 4:
      return gold;
    case 5:
      return crimson;
    default:
      return "#526273";
  }
}

export function tierColorNumber(level: number, isEvo = false): number {
  if (isEvo && level >= 5) return 0xffff4040;
  switch (level) {
    case 1:
      return 0xffd8e2eb;
    case 2:
      return 0xff3ea4ff;
    case 3:
      return 0xffb264ff;
    case 4:
      return 0xfff6c644;
    case 5:
      return 0xffff4040;
    default:
      return 0xff526273;
  }
}

export function ammoColor(family: AmmoId): Color {
  switch (family) {
    case "light":
      return "#f09a36";
    case "heavy":
      return "#35c490";
    case "shells":
      return "#e64538";
    case "sniper":
      return "#6e85ff";
    default:
      return textPrimary;
  }
}

export function ammoLabel(family: AmmoId, prompts: Prompts): string {
  switch (family) {
    case "light":
      return prompts.label("Light", "轻型弹药");
    case "heavy":
      return prompts.label("Heavy", "重型弹药");
    case "shells":
      return prompts.label("Shells", "霰弹");
    case "sniper":
      return prompts.label("Sniper", "狙击弹");
    default:
      return family;
  }
}

export function healLabel(id: HealId, prompts: Prompts): string {
  switch (id) {
    case "syringe":
      return prompts.label("Syringe", "注射器");
    case "medkit":
      return prompts.label("Medkit", "医疗箱");
    case "cell":
      return prompts.label("Shield Cell", "小型护盾电池");
    case "battery":
      return prompts.label("Shield Battery", "大型护盾电池");
    case "phoenix":
      return prompts.label("Phoenix Kit", "凤凰治疗包");
    default:
      return id;
  }
}

export function healShortLabel(id: HealId, prompts: Prompts): string {
  switch (id) {
    case "syringe":
      return prompts.label("Syringe", "注射器");
    case "medkit":
      return prompts.label("Medkit", "医疗箱");
    case "cell":
      return prompts.label("Cell", "小电");
    case "battery":
      return prompts.label("Battery", "大电");
    case "phoenix":
      return prompts.label("Phoenix", "凤凰");
    default:
      return id;
  }
}

export function ordnanceLabel(id: OrdnanceId, prompts: Prompts): string {
  switch (id) {
    case "frag":
      return prompts.label("Frag Grenade", "破片手雷");
    case "cryo-arc":
      return prompts.label("Cryo-Arc", "电弧星");
    case "thermite":
      return prompts.label("Thermite", "铝热剂");
    default:
      return id;
  }
}

export function attachmentLabel(tables: TablesApi, id: string, prompts: Prompts): string {
  const part = tables.tryGet(attachments, id);
  if (!part) return id;
  const lv = `Lv${part.level}`;
  switch (part.socket) {
    case "light-mag":
      return prompts.label(`Light Mag ${lv}`, `轻型弹匣 ${lv}`);
    case "heavy-mag":
      return prompts.label(`Heavy Mag ${lv}`, `重型弹匣 ${lv}`);
    case "sniper-mag":
      return prompts.label(`Sniper Mag ${lv}`, `狙击弹匣 ${lv}`);
    case "stabilizer":
      return prompts.label(`Stabilizer ${lv}`, `枪口稳定器 ${lv}`);
    case "laser":
      return prompts.label(`Laser Sight ${lv}`, `激光瞄准器 ${lv}`);
    case "stock":
      return prompts.label(`Stock ${lv}`, `枪托 ${lv}`);
    case "bolt":
      return prompts.label(`Shotgun Bolt ${lv}`, `霰弹枪栓 ${lv}`);
    case "optic-1x":
      return prompts.label("1× HCOG", "1× 光学镜");
    case "optic-2x":
      return prompts.label("2× Bruiser", "2× 倍镜");
    case "optic-3x":
      return prompts.label("3× Ranger", "3× 倍镜");
    case "optic-4x-8x":
      return prompts.label("4×–8× Variable", "4×–8× 变倍镜");
  }
}

export function itemLabel(tables: TablesApi, id: string, prompts: Prompts): string {
  if (id === "none") return prompts.label("Empty", "空");
  const gun = tables.tryGet(weapons, id);
  if (gun) return gun.name;
  if (tables.has(ammo, id)) return ammoLabel(id as AmmoId, prompts);
  if (tables.has(healing, id)) return healLabel(id as HealId, prompts);
  if (tables.has(ordnance, id)) return ordnanceLabel(id as OrdnanceId, prompts);
  if (tables.has(attachments, id)) return attachmentLabel(tables, id, prompts);
  const pack = tables.tryGet(backpacks, id);
  if (pack) {
    return pack.level === 0
      ? prompts.label("Base Pack (8)", "基础背包 (8)")
      : prompts.label(
          `Backpack Lv${pack.level} (${pack.slots})`,
          `背包 Lv${pack.level} (${pack.slots})`,
        );
  }
  const shield = tables.tryGet(evo, id);
  if (shield) return prompts.label(`Evo Shield Lv${shield.level}`, `进化护甲 Lv${shield.level}`);
  const helm = tables.tryGet(helmets, id);
  if (helm) return prompts.label(`Helmet Lv${helm.level}`, `头盔 Lv${helm.level}`);
  const kd = tables.tryGet(knockdown, id);
  if (kd) return prompts.label(`Knockdown Lv${kd.level}`, `击倒护盾 Lv${kd.level}`);
  if (id === "storm") return prompts.label("Storm", "风暴");
  if (id === "bleed_out") return prompts.label("Bleed Out", "失血淘汰");
  return id;
}

export function itemTier(
  tables: TablesApi,
  id: string,
): { readonly level: number; readonly isEvo: boolean } {
  const part = tables.tryGet(attachments, id);
  if (part) return { level: part.level, isEvo: false };
  const pack = tables.tryGet(backpacks, id);
  if (pack) return { level: pack.level, isEvo: false };
  const armor = tables.tryGet(evo, id);
  if (armor) return { level: armor.level, isEvo: true };
  const helm = tables.tryGet(helmets, id);
  if (helm) return { level: helm.level, isEvo: false };
  const kd = tables.tryGet(knockdown, id);
  if (kd) return { level: kd.level, isEvo: false };
  if (id === "phoenix") return { level: 3, isEvo: false };
  if (id === "battery" || id === "medkit") return { level: 2, isEvo: false };
  if (id === "cell" || id === "syringe") return { level: 1, isEvo: false };
  return { level: 0, isEvo: false };
}

export function transferErrorLabel(reason: string, prompts: Prompts): string {
  switch (reason) {
    case "online":
      return prompts.label("Online transfers unavailable", "联机暂不支持背包转移");
    case "stale":
      return prompts.label("Updated — try again", "物品已变更，请重试");
    case "full":
      return prompts.label("Backpack full", "背包空间不足");
    case "incompatible":
      return prompts.label("Incompatible socket", "配件插槽不兼容");
    case "inaccessible":
      return prompts.label("Out of reach or blocked", "超出距离或被遮挡");
    case "locked":
      return prompts.label("Busy — wait for action", "动作进行中，无法操作");
    case "choose-slot":
      return prompts.label("Select a weapon slot to replace", "请选择要替换的武器槽位");
    case "empty":
      return prompts.label("Nothing left to take", "物品已被取走");
    default:
      return prompts.label(`Action rejected (${reason})`, `操作被拒绝 (${reason})`);
  }
}
