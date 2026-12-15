import { signal, watch } from "@takten/signals";
import type { MeshData } from "@takten/render";

import { bindBox, type BoxProps } from "./box";
import { createNode } from "./create";
import { markPaint, type UiNode } from "./node";

export interface DrawingProps extends BoxProps {
  /**
   * Triangles for a box of this size, from a `MeshWriter`. Runs again when the size or a signal it reads changes.
   * `color` multiplies them, and their outline is smooth.
   */
  readonly draw: (width: number, height: number) => MeshData | undefined;
}

/** A shape that boxes, icons and images cannot make: dials, charts, a minimap. `reveal` does not cut it. */
export function Drawing({ draw, ...box }: DrawingProps): UiNode {
  const node = createNode("Drawing");
  const size = signal({ width: 0, height: 0 });
  watch(() => {
    const { width, height } = size();
    const mesh = width > 0 && height > 0 ? draw(width, height) : undefined;
    node.drawing = { mesh, version: (node.drawing?.version ?? 0) + 1 };
    markPaint(node);
  });
  bindBox(node, {
    ...box,
    onResize(width, height) {
      size.set({ width, height });
      box.onResize?.(width, height);
    },
  });
  return node;
}
