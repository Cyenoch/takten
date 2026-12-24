import { signal, watch } from "@takten/signals";
import type { MeshData } from "@takten/render";

import { bindBox, type BoxProps } from "./box";
import { createNode } from "./create";
import { markPaint, type DrawingContent, type UiNode } from "./node";

export interface DrawingProps extends BoxProps {
  /**
   * Triangles for a box of this size, from a `MeshWriter`. Runs again when the size or a signal it reads changes.
   * `color` multiplies them, and their outline is smooth.
   */
  readonly draw: (width: number, height: number) => MeshData | undefined;
}

function drawingBounds(mesh: MeshData | undefined): DrawingContent["bounds"] {
  if (!mesh || mesh.indices.length < 3) return;
  const { positions } = mesh;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < positions.length; i += 2) {
    const x = positions[i]!;
    const y = positions[i + 1]!;
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  return maxX > minX && maxY > minY ? [minX, minY, maxX, maxY] : undefined;
}

/** A shape that boxes, icons and images cannot make: dials, charts, a minimap. `reveal` does not cut it. */
export function Drawing({ draw, ...box }: DrawingProps): UiNode {
  const node = createNode("Drawing");
  const size = signal({ width: 0, height: 0 });
  watch(() => {
    const { width, height } = size();
    const mesh = width > 0 && height > 0 ? draw(width, height) : undefined;
    node.drawing = { mesh, bounds: drawingBounds(mesh), version: (node.drawing?.version ?? 0) + 1 };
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
