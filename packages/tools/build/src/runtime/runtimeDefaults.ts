import { assetsPlugin } from "@takten/assets";
import type { AnyPlugin } from "@takten/core";
import { savesPlugin } from "@takten/save";
import { tablesPlugin, type MainTableSnapshot } from "@takten/tables";

export function runtimeDefaults(
  provided: readonly AnyPlugin[] = [],
  tablesData?: MainTableSnapshot,
) {
  const defaultPlugins: AnyPlugin[] = [...provided];
  // A game asks for `Saves` without adding anything; whoever runs it may give another one, as the editor does.
  const saves = defaultPlugins.find((p) => p.name === "saves") ?? savesPlugin();
  if (!defaultPlugins.includes(saves)) defaultPlugins.push(saves);
  if (tablesData !== undefined) {
    if (!defaultPlugins.some((p) => p.name === "assets")) defaultPlugins.unshift(assetsPlugin);
    if (!defaultPlugins.some((p) => p.name === "tables")) {
      defaultPlugins.push(tablesPlugin({ mainData: tablesData }));
    }
  }
  return { defaultPlugins, saves };
}
