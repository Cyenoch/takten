/**
 * Outlines of the solid cells of a grid, as closed loops `x0, y0, x1, y1, ...` in cell units with collinear
 * points merged. Solid is always on the right-hand side of the direction of travel, so outer loops run clockwise
 * on screen (positive `polygonArea`) and holes counter-clockwise. Cells that only touch at a corner get
 * separate loops.
 */
export function gridOutlines(
  width: number,
  height: number,
  solid: (x: number, y: number) => boolean,
): number[][] {
  const inside = (x: number, y: number) =>
    x >= 0 && y >= 0 && x < width && y < height && solid(x, y);
  // Outgoing edges of every grid corner, one bit per direction: 0 right, 1 down, 2 left, 3 up.
  const stride = width + 1;
  const edges = new Uint8Array(stride * (height + 1));
  const addEdge = (corner: number, direction: number) => {
    edges[corner] = (edges[corner] as number) | (1 << direction);
  };
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (!inside(x, y)) continue;
      const corner = y * stride + x;
      if (!inside(x, y - 1)) addEdge(corner, 0);
      if (!inside(x + 1, y)) addEdge(corner + 1, 1);
      if (!inside(x, y + 1)) addEdge(corner + stride + 1, 2);
      if (!inside(x - 1, y)) addEdge(corner + stride, 3);
    }
  }
  const step = [1, stride, -1, -stride];
  const loops: number[][] = [];
  for (let start = 0; start < edges.length; start++) {
    // In scan order the first corner of a loop is always its top-left one, which leaves to the right.
    while ((edges[start] as number) & 1) {
      const points: number[] = [];
      let at = start;
      let heading = 3;
      do {
        // Turning right first keeps cells apart that only touch at a corner.
        const out = edges[at] as number;
        const next = [heading + 1, heading, heading + 3]
          .map((d) => d % 4)
          .find((d) => out & (1 << d)) as number;
        if (next !== heading) points.push(at % stride, Math.floor(at / stride));
        edges[at] = out & ~(1 << next);
        heading = next;
        at += step[next] as number;
      } while (at !== start);
      loops.push(points);
    }
  }
  return loops;
}
