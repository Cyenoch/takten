import type { Prompts } from "./menus";
import { isGun, packs, weapons, type Equipment, type Match } from "./state";

export function capacityOf(item: Equipment) {
  return isGun(item) ? weapons[item].magazine : packs[item].limit;
}

export const icons = {
  rifle: "rifle.png",
  scatter: "scatter.png",
  marksman: "marksman.png",
  grenade: "grenade.png",
  medic: "medic.png",
  plate: "plate.png",
} as const satisfies Record<Equipment, string>;

type Phrase = readonly [string, string];
const names = {
  rifle: ["Assault rifle", "突击步枪"],
  scatter: ["Shotgun", "霰弹枪"],
  marksman: ["Marksman rifle", "精确射手步枪"],
  grenade: ["Frag grenade", "破片手雷"],
  medic: ["Med kit", "急救包"],
  plate: ["Armor plate", "护甲板"],
} as const satisfies Record<Equipment, Phrase>;

export function itemName(item: Equipment, { label }: Prompts) {
  const [en, zh] = names[item];
  return label(en, zh);
}
export function progressName(item: Equipment, { label }: Prompts) {
  if (item === "grenade") return label("Throwing", "投掷中");
  if (item === "plate") return label("Plating", "装甲中");
  if (item === "medic") return label("Healing", "治疗中");
  return label("Reloading", "换弹中");
}
export function feedback(match: Match, prompts: Prompts) {
  const { label } = prompts;
  const name = itemName(match.item, prompts);
  switch (match.pickupKind) {
    case "restored":
      return match.item === "plate"
        ? label("Armor restored", "护甲已补充")
        : label("Health restored", "生命已恢复");
    case "stowed":
      return name + " +1";
    case "dropped":
      return label("Dropped " + name, "已丢弃" + name);
    case "full":
      return label(name + " · Full", name + "已满");
    case "empty":
      return label("Out of " + name, "没有" + name);
    case "unneeded":
      return match.item === "plate"
        ? label("Armor full", "护甲已满")
        : label("Health full", "生命已满");
  }
}
