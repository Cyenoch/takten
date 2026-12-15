import type { ComponentMap } from "@takten/scene";

import type { IconSource } from "../ui/icon";

/** Says what entities with the component are, in lists and for those that show nothing on the canvas. */
export interface EntityIcon {
  readonly component: string;
  readonly icon: IconSource;
  /** Also on the canvas while the entity draws something, because that does not tell where the entity is. */
  readonly always?: true;
  /** Default for every entity that has the component. */
  when?(fields: ComponentMap[string]): boolean;
}

export const iconFor = (
  icons: readonly EntityIcon[],
  components: ComponentMap,
): IconSource | undefined =>
  icons.findLast(({ component, when }) => {
    const fields = Object.hasOwn(components, component) ? components[component] : undefined;
    return fields !== undefined && when?.(fields) !== false;
  })?.icon;

export function iconOf(
  icons: readonly EntityIcon[],
  components: ComponentMap,
  hasChildren = false,
): IconSource {
  const known = iconFor(icons, components);
  if (known) return known;
  return hasChildren ? "group" : "Transform2D" in components ? "place" : "entity";
}
