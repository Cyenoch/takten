import type { WeaponsRow } from "@project/tables";
import type { AssetsApi, AssetPath } from "@takten/assets";
import type { LegendId, LegendRole } from "../legends";
import type { HealId, OrdnanceId } from "./shared";

export const WORDMARK_TEXTURE: AssetPath<"texture"> = "ui-wordmark.png";
export const MAP_BASIN_TEXTURE: AssetPath<"texture"> = "ui-map-basin.png";
export const CHAMPION_CREST_TEXTURE: AssetPath<"texture"> = "ui-champion-crest.png";

export const ROLE_BANNERS: Readonly<Record<LegendRole, AssetPath<"texture">>> = {
  assault: "ui-banner-assault.png",
  support: "ui-banner-support.png",
  recon: "ui-banner-recon.png",
  skirmisher: "ui-banner-skirmisher.png",
};

export const LEGEND_PORTRAITS: Readonly<Record<LegendId, AssetPath<"texture">>> = {
  ranger: "legend-ranger.png",
  warden: "legend-warden.png",
  kestrel: "legend-kestrel.png",
  bastion: "legend-bastion.png",
};

export const GEAR_ICONS = {
  helmet: "ui-icon-helmet.png",
  armor: "ui-icon-armor.png",
  backpack: "ui-icon-backpack.png",
  knockdown: "ui-icon-knockdown.png",
} as const satisfies Readonly<Record<string, AssetPath<"texture">>>;

export const HEAL_ICONS: Readonly<Record<HealId, AssetPath<"texture">>> = {
  cell: "ui-icon-cell.png",
  battery: "ui-icon-battery.png",
  syringe: "ui-icon-syringe.png",
  medkit: "ui-icon-medkit.png",
  phoenix: "ui-icon-phoenix.png",
};

export const ORDNANCE_ICONS: Readonly<Record<OrdnanceId, AssetPath<"texture">>> = {
  frag: "ui-icon-ordnance.png",
  thermite: "ui-icon-thermite.png",
  "cryo-arc": "ui-icon-cryo.png",
};

export const WEAPON_ROLE_ICONS: Readonly<Record<WeaponsRow["role"], AssetPath<"texture">>> = {
  assault: "ui-icon-rifle.png",
  smg: "ui-icon-smg.png",
  shotgun: "ui-icon-shotgun.png",
  marksman: "ui-icon-sniper.png",
  sniper: "ui-icon-sniper.png",
};

export const ALL_UI_TEXTURES: readonly AssetPath<"texture">[] = [
  WORDMARK_TEXTURE,
  MAP_BASIN_TEXTURE,
  CHAMPION_CREST_TEXTURE,
  ...Object.values(ROLE_BANNERS),
  ...Object.values(LEGEND_PORTRAITS),
  ...Object.values(GEAR_ICONS),
  ...Object.values(HEAL_ICONS),
  ...Object.values(ORDNANCE_ICONS),
  "ui-icon-rifle.png",
  "ui-icon-smg.png",
  "ui-icon-shotgun.png",
  "ui-icon-sniper.png",
];

export function roleBannerFor(role: LegendRole): AssetPath<"texture"> {
  return ROLE_BANNERS[role] ?? ROLE_BANNERS.assault;
}

export function weaponIconForRole(role: WeaponsRow["role"]): AssetPath<"texture"> {
  return WEAPON_ROLE_ICONS[role];
}

export function healIconForId(id: HealId): AssetPath<"texture"> {
  return HEAL_ICONS[id] ?? "ui-icon-syringe.png";
}

export function ordnanceIconForId(id: OrdnanceId): AssetPath<"texture"> {
  return ORDNANCE_ICONS[id] ?? "ui-icon-ordnance.png";
}

/** Retains all authored UI wordmarks, banners, portraits, crests, and item icons for the scope. */
export function retainRoyaleUiTextures(assets: AssetsApi): () => void {
  const handles = ALL_UI_TEXTURES.map((path) => assets.texture(path));
  return assets.retain(handles);
}

/** Chamfered tactical plate path (45-deg top-left & bottom-right faceted cuts, Suncrest signature). */
export function chamferFramePath(width: number, height: number, cut = 10): string {
  const c = Math.min(cut, width * 0.35, height * 0.35);
  return (
    `M ${c} 0 L ${width} 0 L ${width} ${height - c} ` +
    `L ${width - c} ${height} L 0 ${height} L 0 ${c} Z`
  );
}

/** Symmetric 45-deg faceted notch plate path on all 4 corners. */
export function facetedOctagonPath(width: number, height: number, cut = 8): string {
  const c = Math.min(cut, width * 0.32, height * 0.32);
  return (
    `M ${c} 0 L ${width - c} 0 L ${width} ${c} L ${width} ${height - c} ` +
    `L ${width - c} ${height} L ${c} ${height} L 0 ${height - c} L 0 ${c} Z`
  );
}

/** Slanted tactical parallelogram path for Apex nav tabs, headers, and roster tiles. */
export function slantedPlatePath(width: number, height: number, skew = 14): string {
  const s = Math.min(skew, width * 0.35);
  return `M ${s} 0 L ${width} 0 L ${width - s} ${height} L 0 ${height} Z`;
}

/** Hexagonal tactical emblem frame used behind Legend role badges & crests. */
export function hexBadgePath(size: number): string {
  const h = size * 0.5;
  const q = size * 0.25;
  return `M ${h} 0 L ${size} ${q} L ${size} ${size - q} L ${h} ${size} L 0 ${size - q} L 0 ${q} Z`;
}

/** Diamond rank/emblem path used in Champion Squad & Match Summary plaques. */
export function diamondBadgePath(size: number): string {
  const h = size * 0.5;
  return `M ${h} 0 L ${size} ${h} L ${h} ${size} L 0 ${h} Z`;
}
