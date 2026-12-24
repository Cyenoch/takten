import { attachments, sights, weapons, type AttachmentsRow } from "@project/tables";
import type { ComponentSnapshot } from "@takten/ecs";
import type { TablesApi } from "@takten/tables";
import { fittedStats } from "./handling";
import type { Weapon } from "./items";

export type Gun = ComponentSnapshot<typeof Weapon.schema>;
const mounts = ["magazine", "barrel", "stock", "bolt", "optic"] as const;
export type Mount = (typeof mounts)[number];

function mount(part: AttachmentsRow): Mount {
  switch (part.socket) {
    case "laser":
    case "stabilizer":
      return "barrel";
    case "stock":
    case "bolt":
      return part.socket;
    case "heavy-mag":
    case "sniper-mag":
    case "light-mag":
      return "magazine";
    default:
      return "optic";
  }
}

export function weaponStats(tables: TablesApi, gun: Gun, zoom = 1) {
  if (gun.gun === "none") throw Error("Empty weapon instance");
  const base = tables.get(weapons, gun.gun);
  const stats = { ...base };
  let sight = tables.get(sights, "iron");
  let magnification = 1;
  for (const key of mounts) {
    const id = gun[key];
    if (id === "none") continue;
    const part = tables.get(attachments, id);
    const fitted = fittedStats(base, part);
    switch (key) {
      case "magazine":
        stats.magazine = fitted.magazine;
        break;
      case "bolt":
        stats.interval = fitted.interval;
        break;
      case "barrel":
        stats.verticalKick = fitted.verticalKick;
        stats.lateralKick = fitted.lateralKick;
        stats.hipSpread = fitted.hipSpread;
        break;
      case "stock":
        stats.reload = fitted.reload;
        stats.adsSteps = fitted.adsSteps;
        stats.strafe = fitted.strafe;
        break;
      case "optic": {
        magnification = zoom === part.maxZoom ? part.maxZoom : part.minZoom;
        const profile = tables.tryGet(sights, "optic-" + magnification + "x");
        if (!profile) throw Error("Missing sight for " + part.id + " at " + magnification + "x");
        sight = profile;
        break;
      }
    }
  }
  return { ...stats, magnification, sight: { ...sight, reach: Math.min(sight.reach, base.range) } };
}

/** Gun exchanges retain equal tiers. Loose optics can upgrade magnification within a tier. */
export function fit(
  tables: TablesApi,
  gun: Gun,
  part: AttachmentsRow,
  mode: "pickup" | "exchange" | "manual" = "pickup",
) {
  if (gun.gun === "none" || !tables.get(weapons, gun.gun).sockets.includes(part.socket))
    return undefined;
  const key = mount(part);
  const prior = gun[key];
  if (prior !== "none" && mode !== "manual") {
    const current = tables.get(attachments, prior);
    const betterZoom = mode === "pickup" && key === "optic" && part.maxZoom > current.maxZoom;
    if (current.level > part.level || (current.level === part.level && !betterZoom))
      return undefined;
  }
  gun[key] = part.id;
  return prior;
}

/** Keep the losing fitting on the displaced gun whenever that socket accepts it. */
export function transferFittings(tables: TablesApi, incoming: Gun, outgoing: Gun) {
  const loose: AttachmentsRow[] = [];
  for (const key of mounts) {
    const id = outgoing[key];
    if (id === "none") continue;
    const prior = fit(tables, incoming, tables.get(attachments, id), "exchange");
    if (prior === undefined) continue;
    outgoing[key] = "none";
    if (prior !== "none") {
      const part = tables.get(attachments, prior);
      if (fit(tables, outgoing, part) === undefined) loose.push(part);
    }
  }
  return loose;
}
