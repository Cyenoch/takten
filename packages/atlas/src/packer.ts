import type {
  MaxRectsHeuristic,
  PackedPageLayout,
  PackedRectPlacement,
  PackerOptions,
  PackInputRect,
  PackingStrategy,
} from "./types";

interface FreeRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface PlacedBox {
  readonly id: string;
  readonly boxX: number;
  readonly boxY: number;
  readonly width: number;
  readonly height: number;
}

function nextPowerOfTwo(n: number): number {
  if (n <= 1) return 1;
  let v = 1;
  while (v < n) v *= 2;
  return v;
}

function prevPowerOfTwo(n: number): number {
  if (n < 1) return 0;
  let v = 1;
  while (v * 2 <= n) v *= 2;
  return v;
}

class MaxRectsBin {
  private free: FreeRect[];

  constructor(width: number, height: number) {
    this.free = [{ x: 0, y: 0, w: width, h: height }];
  }

  insert(w: number, h: number, heuristic: MaxRectsHeuristic): { x: number; y: number } | null {
    let bestScore1 = Number.POSITIVE_INFINITY;
    let bestScore2 = Number.POSITIVE_INFINITY;
    let best: { x: number; y: number } | null = null;

    for (let i = 0; i < this.free.length; i++) {
      const r = this.free[i]!;
      if (r.w < w || r.h < h) continue;
      let score1: number;
      let score2: number;
      if (heuristic === "best-area") {
        score1 = r.w * r.h - w * h;
        score2 = Math.min(r.w - w, r.h - h);
      } else if (heuristic === "bottom-left") {
        score1 = r.y + h;
        score2 = r.x;
      } else {
        const leftoverH = r.w - w;
        const leftoverV = r.h - h;
        score1 = Math.min(leftoverH, leftoverV);
        score2 = Math.max(leftoverH, leftoverV);
      }
      if (score1 < bestScore1 || (score1 === bestScore1 && score2 < bestScore2)) {
        bestScore1 = score1;
        bestScore2 = score2;
        best = { x: r.x, y: r.y };
      }
    }

    if (!best) return null;

    const placed: FreeRect = { x: best.x, y: best.y, w, h };
    let count = this.free.length;
    for (let i = 0; i < count; i++) {
      if (this.splitFreeRect(this.free[i]!, placed)) {
        this.free.splice(i, 1);
        i--;
        count--;
      }
    }
    this.pruneFreeList();
    return best;
  }

  private splitFreeRect(free: FreeRect, used: FreeRect): boolean {
    if (
      used.x >= free.x + free.w ||
      used.x + used.w <= free.x ||
      used.y >= free.y + free.h ||
      used.y + used.h <= free.y
    ) {
      return false;
    }

    if (used.x < free.x + free.w && used.x + used.w > free.x) {
      if (used.y > free.y && used.y < free.y + free.h) {
        this.free.push({ x: free.x, y: free.y, w: free.w, h: used.y - free.y });
      }
      if (used.y + used.h < free.y + free.h) {
        this.free.push({
          x: free.x,
          y: used.y + used.h,
          w: free.w,
          h: free.y + free.h - (used.y + used.h),
        });
      }
    }

    if (used.y < free.y + free.h && used.y + used.h > free.y) {
      if (used.x > free.x && used.x < free.x + free.w) {
        this.free.push({ x: free.x, y: free.y, w: used.x - free.x, h: free.h });
      }
      if (used.x + used.w < free.x + free.w) {
        this.free.push({
          x: used.x + used.w,
          y: free.y,
          w: free.x + free.w - (used.x + used.w),
          h: free.h,
        });
      }
    }

    return true;
  }

  private pruneFreeList(): void {
    for (let i = 0; i < this.free.length; i++) {
      const a = this.free[i]!;
      for (let j = i + 1; j < this.free.length; j++) {
        const b = this.free[j]!;
        if (contains(b, a)) {
          this.free.splice(i, 1);
          i--;
          break;
        }
        if (contains(a, b)) {
          this.free.splice(j, 1);
          j--;
        }
      }
    }
  }
}

function contains(outer: FreeRect, inner: FreeRect): boolean {
  return (
    inner.x >= outer.x &&
    inner.y >= outer.y &&
    inner.x + inner.w <= outer.x + outer.w &&
    inner.y + inner.h <= outer.y + outer.h
  );
}

interface BinPassResult {
  readonly layout: PackedPageLayout;
  readonly overflow: readonly PackInputRect[];
}

function packBinPass(
  rects: readonly PackInputRect[],
  binWidth: number,
  binHeight: number,
  pageIndex: number,
  options: PackerOptions,
  stopOnMiss: boolean,
): BinPassResult | null {
  const { padding, extrude, powerOfTwo, heuristic } = options;
  const bin = new MaxRectsBin(binWidth + padding, binHeight + padding);
  const placed: PlacedBox[] = [];
  const overflow: PackInputRect[] = [];
  let maxX = 0;
  let maxY = 0;
  let coveredPixels = 0;

  for (const rect of rects) {
    const extW = rect.width + extrude * 2;
    const extH = rect.height + extrude * 2;
    const pos = bin.insert(extW + padding, extH + padding, heuristic);
    if (!pos) {
      if (stopOnMiss) return null;
      overflow.push(rect);
      continue;
    }
    placed.push({ id: rect.id, boxX: pos.x, boxY: pos.y, width: rect.width, height: rect.height });
    const right = pos.x + extW;
    const bottom = pos.y + extH;
    if (right > maxX) maxX = right;
    if (bottom > maxY) maxY = bottom;
    coveredPixels += extW * extH;
  }

  if (placed.length === 0) return null;

  let pageWidth = Math.max(1, maxX);
  let pageHeight = Math.max(1, maxY);
  if (powerOfTwo) {
    pageWidth = nextPowerOfTwo(pageWidth);
    pageHeight = nextPowerOfTwo(pageHeight);
    if (pageWidth > binWidth || pageHeight > binHeight) return null;
  }

  const placements: PackedRectPlacement[] = placed.map((box) => ({
    id: box.id,
    x: box.boxX + extrude,
    y: box.boxY + extrude,
    width: box.width,
    height: box.height,
  }));

  return {
    layout: {
      pageIndex,
      width: pageWidth,
      height: pageHeight,
      rects: placements,
      occupancy: coveredPixels / (pageWidth * pageHeight),
    },
    overflow,
  };
}

function packSingleOptimal(
  rects: readonly PackInputRect[],
  effMaxW: number,
  effMaxH: number,
  options: PackerOptions,
): PackedPageLayout | null {
  const { padding, extrude, powerOfTwo } = options;
  let minWidth = 1;
  let totalArea = 0;
  for (const rect of rects) {
    const extW = rect.width + extrude * 2;
    const extH = rect.height + extrude * 2;
    if (extW > minWidth) minWidth = extW;
    totalArea += (extW + padding) * (extH + padding);
  }

  const candidates = new Set<number>();
  if (powerOfTwo) {
    let w = nextPowerOfTwo(minWidth);
    while (w < effMaxW) {
      candidates.add(w);
      w *= 2;
    }
    candidates.add(effMaxW);
  } else {
    const sqrtSide = Math.ceil(Math.sqrt(totalArea));
    for (const factor of [0.8, 0.95, 1.05, 1.2, 1.4, 1.75]) {
      const w = Math.min(effMaxW, Math.max(minWidth, Math.ceil(sqrtSide * factor)));
      candidates.add(w);
    }
    candidates.add(minWidth);
    candidates.add(effMaxW);
  }

  let best: PackedPageLayout | null = null;
  let bestScore = Number.POSITIVE_INFINITY;
  let bestMaxSide = Number.POSITIVE_INFINITY;

  for (const width of candidates) {
    const pass = packBinPass(rects, width, effMaxH, 0, options, true);
    if (!pass) continue;
    const attempt = pass.layout;
    const area = attempt.width * attempt.height;
    const aspect =
      Math.max(attempt.width, attempt.height) /
      Math.max(1, Math.min(attempt.width, attempt.height));
    // Favor minimal area with a gentle preference against extreme thin strips
    const score = area * (1 + 0.03 * Math.max(0, aspect - 1));
    const maxSide = Math.max(attempt.width, attempt.height);
    if (score < bestScore || (score === bestScore && maxSide < bestMaxSide)) {
      best = attempt;
      bestScore = score;
      bestMaxSide = maxSide;
    }
  }
  return best;
}

/**
 * Deterministic MaxRects 2D bin packer with compact near-square area optimization,
 * strict power-of-two enforcement, and automatic multi-page overflow splitting.
 */
export const maxRectsPacker: PackingStrategy = {
  name: "maxrects",
  pack(rects, options) {
    if (rects.length === 0) return [];
    const { maxWidth, maxHeight, extrude, powerOfTwo } = options;

    // When powerOfTwo is enabled, clamp effective page bounds to the largest PoT <= maxWidth/maxHeight
    const effMaxW = powerOfTwo ? prevPowerOfTwo(maxWidth) : maxWidth;
    const effMaxH = powerOfTwo ? prevPowerOfTwo(maxHeight) : maxHeight;
    if (effMaxW < 1 || effMaxH < 1) {
      throw new Error(
        `[atlas] invalid effective maxSize ${effMaxW}x${effMaxH} for ${maxWidth}x${maxHeight}`,
      );
    }

    for (const rect of rects) {
      if (
        !Number.isInteger(rect.width) ||
        rect.width <= 0 ||
        !Number.isInteger(rect.height) ||
        rect.height <= 0
      ) {
        throw new Error(
          `[atlas] invalid rect dimensions for "${rect.id}": ${rect.width}x${rect.height}`,
        );
      }
      const needW = rect.width + extrude * 2;
      const needH = rect.height + extrude * 2;
      const requiredW = powerOfTwo ? nextPowerOfTwo(needW) : needW;
      const requiredH = powerOfTwo ? nextPowerOfTwo(needH) : needH;
      if (requiredW > effMaxW || requiredH > effMaxH) {
        throw new Error(
          `[atlas] frame "${rect.id}" (${rect.width}x${rect.height}, with extrude=${extrude} → ${needW}x${needH}) exceeds maxSize ${maxWidth}x${maxHeight}`,
        );
      }
    }

    // Deterministic packing order: longest side desc → area desc → id asc
    const sorted = [...rects].sort((a, b) => {
      const sideDiff = Math.max(b.width, b.height) - Math.max(a.width, a.height);
      if (sideDiff !== 0) return sideDiff;
      const areaDiff = b.width * b.height - a.width * a.height;
      if (areaDiff !== 0) return areaDiff;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });

    const single = packSingleOptimal(sorted, effMaxW, effMaxH, options);
    if (single) return [single];

    const pages: PackedPageLayout[] = [];
    let remaining: readonly PackInputRect[] = sorted;

    while (remaining.length > 0) {
      const compact = packSingleOptimal(remaining, effMaxW, effMaxH, options);
      if (compact) {
        pages.push({ ...compact, pageIndex: pages.length });
        break;
      }

      const pass = packBinPass(remaining, effMaxW, effMaxH, pages.length, options, false);
      if (!pass) {
        const head = remaining[0]!;
        throw new Error(
          `[atlas] failed to place frame "${head.id}" (${head.width}x${head.height}) inside ${effMaxW}x${effMaxH}`,
        );
      }
      pages.push(pass.layout);
      remaining = pass.overflow;
    }

    return pages;
  },
};
