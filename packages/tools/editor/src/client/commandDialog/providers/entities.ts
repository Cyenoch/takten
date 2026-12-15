import { locate } from "@takten/commands";
import { entitiesOf, isObject, own } from "@takten/scene";

import { titleText } from "../../messages";
import { entityName, entityRows } from "../../tree";
import { COMMAND_DIALOG_MESSAGES } from "../messages";
import type { CommandDialogDataSource, CommandDialogHostActions, CommandItem } from "../types";
import { runWithVisualMode } from "./documents";

/** Builds CommandItems for entities in the currently active resolved scene or prefab document using parent-first hierarchy order. */
export function buildEntitiesItems(
  source: CommandDialogDataSource,
  actions: CommandDialogHostActions,
): readonly CommandItem[] {
  const open = source.openDocument;
  if (open.kind !== "ok") return [];

  const m = COMMAND_DIALOG_MESSAGES;
  const { file, resolved } = open;
  const rows = entityRows(
    open.source,
    resolved,
    () => true,
    () => false,
  );
  const sourceEntities = entitiesOf(open.source);

  const items: CommandItem[] = [];
  for (const row of rows) {
    const entity = resolved.entities.get(row.id);
    if (!entity) continue;
    const compNames = Object.keys(entity.components);
    const compTitles = compNames.map((name) => {
      const type = source.registry.get(name);
      return titleText(type?.title, name);
    });
    const subtitle = compTitles.slice(0, 3).join(" · ");
    const name = entityName(resolved, entity.id);
    const located = locate(open.source, entity.id);
    const ownSource = own(sourceEntities, row.ownId);
    const ownPrefabRaw = isObject(ownSource) ? own(ownSource, "prefab") : undefined;
    const ownPrefab = typeof ownPrefabRaw === "string" ? ownPrefabRaw : undefined;
    const prefabOrigin = located?.kind === "inherited" ? located.prefab : ownPrefab;
    const keywords = [
      entity.id,
      ...(row.ownId !== entity.id ? [row.ownId] : []),
      ...compNames,
      ...compTitles,
      ...(prefabOrigin !== undefined ? [prefabOrigin, "prefab"] : []),
    ].join(" ");

    items.push({
      id: `entity:${file}:${entity.id}`,
      domain: "entity",
      title: name,
      ...(subtitle !== "" ? { subtitle } : {}),
      keywords,
      section: m.sections.entities,
      icon: source.getEntityIcon(entity.components, row.hasChildren),
      ...(entity.inherited !== null || row.isInstance
        ? { badge: m.badges.prefab, badgeTone: "neutral" as const }
        : {}),
      frecencyEligible: false,
      primaryAction: {
        label: m.actions.frameAndSelect,
        transfersFocus: true,
        run: () =>
          runWithVisualMode(actions, () => actions.goToEntity(file, [entity.id], { frame: true })),
      },
      secondaryAction: {
        label: m.actions.focusInspector,
        transfersFocus: true,
        run: () =>
          runWithVisualMode(actions, () =>
            actions.goToEntity(file, [entity.id], { focusInspector: true }),
          ),
      },
    });
  }

  return items;
}
