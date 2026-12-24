import { buildDatabaseMainSnapshot, parseTableCsvToData } from "@takten/tables/schema";
import database from "../tables";
import ammo from "../../tables/ammo.csv" with { type: "text" };
import attachments from "../../tables/attachments.csv" with { type: "text" };
import audio from "../../tables/audio.csv" with { type: "text" };
import backpacks from "../../tables/backpacks.csv" with { type: "text" };
import carrier from "../../tables/carrier.csv" with { type: "text" };
import effects from "../../tables/effects.csv" with { type: "text" };
import evo from "../../tables/evo.csv" with { type: "text" };
import flight from "../../tables/flight.csv" with { type: "text" };
import healing from "../../tables/healing.csv" with { type: "text" };
import helmets from "../../tables/helmets.csv" with { type: "text" };
import knockdown from "../../tables/knockdown.csv" with { type: "text" };
import loot from "../../tables/loot.csv" with { type: "text" };
import motion from "../../tables/motion.csv" with { type: "text" };
import ordnance from "../../tables/ordnance.csv" with { type: "text" };
import pool from "../../tables/pool.csv" with { type: "text" };
import props from "../../tables/props.csv" with { type: "text" };
import rings from "../../tables/rings.csv" with { type: "text" };
import routes from "../../tables/routes.csv" with { type: "text" };
import sights from "../../tables/sights.csv" with { type: "text" };
import sites from "../../tables/sites.csv" with { type: "text" };
import surfaces from "../../tables/surfaces.csv" with { type: "text" };
import weapons from "../../tables/weapons.csv" with { type: "text" };

const sources = {
  ammo,
  attachments,
  audio,
  backpacks,
  carrier,
  effects,
  evo,
  flight,
  healing,
  helmets,
  knockdown,
  loot,
  motion,
  ordnance,
  pool,
  props,
  rings,
  routes,
  sights,
  sites,
  surfaces,
  weapons,
};
export function serverTables() {
  const entries = database.tableList.map((table) => {
    const name = table.name as keyof typeof sources;
    return [name, parseTableCsvToData(table, sources[name], "tables/" + name + ".csv")] as const;
  });
  return buildDatabaseMainSnapshot(database, Object.fromEntries(entries));
}
