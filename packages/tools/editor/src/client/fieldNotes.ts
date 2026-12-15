import type { ResolvedEntity } from "@takten/scene";

import { t } from "./messages";

/** What people would otherwise take for a fault, because another component does not follow the field. */
export function fieldNote(
  { components }: Pick<ResolvedEntity, "components">,
  component: string,
  field: string,
): string | null {
  const { scaleX = 1, scaleY = 1 } = components.Transform2D ?? {};
  const isScaled = scaleX !== 1 || scaleY !== 1;
  return component === "Collider2D" && field === "shape" && isScaled
    ? t.components.keepsSize
    : null;
}
