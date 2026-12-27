interface RasterTarget {
  readonly width: number;
  readonly height: number;
  readonly frontFace: "ccw" | "cw" | "both";
  readonly charge?: (area: number) => void;
}

/** Signed screen-space triangle coverage with affine depth and barycentric weights. */
export function rasterTriangle(
  points: Float64Array,
  a: number,
  b: number,
  c: number,
  { width, height, frontFace, charge }: RasterTarget,
  visit: (x: number, y: number, depth: number, u: number, v: number, w: number) => void,
) {
  const ax = points[a * 3]!,
    ay = points[a * 3 + 1]!,
    az = points[a * 3 + 2]!;
  const bx = points[b * 3]!,
    by = points[b * 3 + 1]!,
    bz = points[b * 3 + 2]!;
  const cx = points[c * 3]!,
    cy = points[c * 3 + 1]!,
    cz = points[c * 3 + 2]!;
  const area = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
  // The image projection flips Y, so a counterclockwise face has negative area.
  if (!area || (frontFace !== "both" && frontFace !== (area < 0 ? "ccw" : "cw"))) return;
  const left = Math.max(0, Math.ceil(Math.min(ax, bx, cx)));
  const right = Math.min(width - 1, Math.floor(Math.max(ax, bx, cx)));
  const top = Math.max(0, Math.ceil(Math.min(ay, by, cy)));
  const bottom = Math.min(height - 1, Math.floor(Math.max(ay, by, cy)));
  if (right < left || bottom < top) return;
  charge?.((right - left + 1) * (bottom - top + 1));
  for (let y = top; y <= bottom; y++) {
    for (let x = left; x <= right; x++) {
      const v = ((x - ax) * (cy - ay) - (y - ay) * (cx - ax)) / area;
      const w = ((bx - ax) * (y - ay) - (by - ay) * (x - ax)) / area;
      const u = 1 - v - w;
      if (u < -1e-10 || v < -1e-10 || w < -1e-10) continue;
      visit(x, y, u * az + v * bz + w * cz, u, v, w);
    }
  }
}
