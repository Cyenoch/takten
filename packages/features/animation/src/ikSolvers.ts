import { angleDelta, detAtan2, detCos, detSin, v2 } from "@takten/math";

/**
 * Joint positions of a chain, root first, with the tip as the last point: one more than it has bones.
 * Solvers move the points and keep the bone lengths.
 */
export type ChainPoints = v2.Vec2[];

const point = (points: ChainPoints, i: number): v2.Vec2 => points[i] as v2.Vec2;

function distance(a: v2.Vec2, b: v2.Vec2): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  return Math.sqrt(dx * dx + dy * dy);
}

export const directionOf = (points: ChainPoints, bone: number): number => {
  const a = point(points, bone);
  const b = point(points, bone + 1);
  return detAtan2(b.y - a.y, b.x - a.x);
};

/** Moves `out` to lie `length` away from `anchor`, in the direction it already has. */
function keepDistance(out: v2.Vec2, anchor: v2.Vec2, length: number): void {
  const d = distance(anchor, out);
  // Two joints on the same spot have no direction; any one will do.
  if (d === 0) v2.set(out, anchor.x + length, anchor.y);
  else {
    const s = length / d;
    v2.set(out, anchor.x + (out.x - anchor.x) * s, anchor.y + (out.y - anchor.y) * s);
  }
}

/** Exact for two bones. The joint bends to the side of positive rotation unless `flip` is set. */
export function solveTwoBone(points: ChainPoints, target: v2.Vec2, flip: boolean): void {
  const root = point(points, 0);
  const l1 = distance(root, point(points, 1));
  const l2 = distance(point(points, 1), point(points, 2));
  const toTarget = distance(root, target);
  const dirX = toTarget === 0 ? 1 : (target.x - root.x) / toTarget;
  const dirY = toTarget === 0 ? 0 : (target.y - root.y) / toTarget;
  const reach = v2.clamp(toTarget, Math.abs(l1 - l2), l1 + l2);
  // Where the joint projects onto the line to the target; with equal bones folded shut it is the root.
  const along = reach === 0 ? 0 : (l1 * l1 - l2 * l2 + reach * reach) / (2 * reach);
  const aside = Math.sqrt(Math.max(0, l1 * l1 - along * along)) * (flip ? 1 : -1);
  v2.set(
    point(points, 1),
    root.x + dirX * along - dirY * aside,
    root.y + dirY * along + dirX * aside,
  );
  v2.set(point(points, 2), root.x + dirX * reach, root.y + dirY * reach);
}

/** FABRIK (Aristidou and Lasenby 2011): natural-looking bends for chains of any length. */
export function solveFabrik(points: ChainPoints, target: v2.Vec2, iterations: number): void {
  const bones = points.length - 1;
  const lengths = Array.from({ length: bones }, (_, i) =>
    distance(point(points, i), point(points, i + 1)),
  );
  const total = lengths.reduce((sum, l) => sum + l, 0);
  const root = { ...point(points, 0) };
  const tip = point(points, bones);
  const far = distance(root, target) >= total;

  if (!far) bendIfStraight(points, target, total);
  for (let n = 0; n < (far ? 1 : iterations); n++) {
    if (!far) {
      if (distance(tip, target) <= total * 1e-6) return;
      v2.set(tip, target.x, target.y);
      for (let i = bones - 1; i >= 0; i--) {
        keepDistance(point(points, i), point(points, i + 1), lengths[i] as number);
      }
    }
    v2.set(point(points, 0), root.x, root.y);
    for (let i = 0; i < bones; i++) {
      // Out of reach: every bone points straight at the target.
      if (far) v2.set(point(points, i + 1), target.x, target.y);
      keepDistance(point(points, i + 1), point(points, i), lengths[i] as number);
    }
  }
}

/** A chain in line with its target would only slide along the line and never bend. */
function bendIfStraight(points: ChainPoints, target: v2.Vec2, total: number): void {
  const root = point(points, 0);
  const tip = point(points, points.length - 1);
  const dx = tip.x - root.x;
  const dy = tip.y - root.y;
  const off = (p: v2.Vec2) => Math.abs((p.x - root.x) * dy - (p.y - root.y) * dx);
  const limit = total * total * 1e-6;
  if (off(target) > limit || points.some((p) => off(p) > limit)) return;
  for (let i = 1; i < points.length - 1; i++) {
    const p = point(points, i);
    v2.set(p, p.x + dy * 0.01, p.y - dx * 0.01);
  }
}

/**
 * Cyclic coordinate descent: turns one bone at a time, last one first. Use it when bones have limits.
 * `limit(bone, turn)` returns how much of a turn the bone may make.
 */
export function solveCcd(
  points: ChainPoints,
  target: v2.Vec2,
  iterations: number,
  limit: (bone: number, turn: number) => number,
): void {
  const bones = points.length - 1;
  const tip = point(points, bones);
  for (let n = 0; n < iterations; n++) {
    for (let bone = bones - 1; bone >= 0; bone--) {
      const pivot = point(points, bone);
      const from = detAtan2(tip.y - pivot.y, tip.x - pivot.x);
      const to = detAtan2(target.y - pivot.y, target.x - pivot.x);
      const turn = limit(bone, angleDelta(from, to));
      const cos = detCos(turn);
      const sin = detSin(turn);
      for (let i = bone + 1; i <= bones; i++) {
        const p = point(points, i);
        const x = p.x - pivot.x;
        const y = p.y - pivot.y;
        v2.set(p, pivot.x + cos * x - sin * y, pivot.y + sin * x + cos * y);
      }
    }
  }
}
