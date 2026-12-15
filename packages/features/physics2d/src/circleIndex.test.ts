import { describe, expect, test } from "bun:test";
import { NULL_ENTITY, entitySlot, makeEntityId, type EntityId } from "@takten/ecs";
import { closestOnSegment, createRng, xxHash32Words } from "@takten/math";

import { CircleIndex2D } from "./index";

interface Spec {
  readonly entity: EntityId;
  x: number;
  y: number;
  r: number;
}

const bySlot = (a: EntityId, b: EntityId): number => entitySlot(a) - entitySlot(b);

describe("CircleIndex2D", () => {
  test("agrees with brute force on circle, AABB, swept segment, nearest and pair queries", () => {
    const rng = createRng(0x5eed1234);
    const range = (lo: number, hi: number) => lo + rng() * (hi - lo);
    const index = new CircleIndex2D();
    const specs: Spec[] = [];

    for (let i = 0; i < 320; i++) {
      const slot = i * 3 + 1;
      const entity = makeEntityId(slot, (i % 7) + 1);
      // Mix point-radius (0), normal crowd radii, and huge boss radii (> MAX_CELLS).
      const r = i % 25 === 0 ? 0 : i % 40 === 1 ? range(180, 320) : range(4, 24);
      const s: Spec = { entity, x: range(-900, 900), y: range(-700, 700), r };
      specs.push(s);
      index.set(s.entity, s.x, s.y, s.r);
    }

    expect(index.size).toBe(specs.length);
    const reusable: EntityId[] = [];

    for (let q = 0; q < 150; q++) {
      const x = range(-950, 950);
      const y = range(-750, 750);
      const r = q % 15 === 0 ? 0 : range(1, 140);

      const expectedCircle = specs
        .filter((s) => (s.x - x) ** 2 + (s.y - y) ** 2 <= (s.r + r) ** 2)
        .map((s) => s.entity)
        .sort(bySlot);
      expect(index.overlapCircle(x, y, r)).toEqual(expectedCircle);
      expect(index.overlapCircle(x, y, r, reusable)).toBe(reusable);
      expect(reusable).toEqual(expectedCircle);

      const w = range(0, 180);
      const h = range(0, 180);
      const [minX, minY, maxX, maxY] = [x - w, y - h, x + w, y + h];
      const expectedAabb = specs
        .filter((s) => {
          const cx = s.x < minX ? minX : s.x > maxX ? maxX : s.x;
          const cy = s.y < minY ? minY : s.y > maxY ? maxY : s.y;
          return (s.x - cx) ** 2 + (s.y - cy) ** 2 <= s.r * s.r;
        })
        .map((s) => s.entity)
        .sort(bySlot);
      expect(index.overlapAabb(minX, minY, maxX, maxY, reusable)).toEqual(expectedAabb);

      const x1 = x + range(-300, 300);
      const y1 = y + range(-300, 300);
      const sr = q % 10 === 0 ? 0 : range(1, 30);
      const scratch = { x: 0, y: 0 };
      const expectedSeg = specs
        .filter((s) => {
          closestOnSegment(scratch, s.x, s.y, x, y, x1, y1);
          return (s.x - scratch.x) ** 2 + (s.y - scratch.y) ** 2 <= (s.r + sr) ** 2;
        })
        .map((s) => s.entity)
        .sort(bySlot);
      expect(index.overlapSegment(x, y, x1, y1, sr, reusable)).toEqual(expectedSeg);

      const accept = q % 2 === 0 ? undefined : (e: EntityId) => (entitySlot(e) & 1) === 1;
      let bestEntity: EntityId | null = null;
      let bestDist = Infinity;
      for (const s of specs) {
        if (accept && !accept(s.entity)) continue;
        const d = Math.sqrt((s.x - x) ** 2 + (s.y - y) ** 2) - s.r;
        if (d > r) continue;
        if (
          d < bestDist ||
          (d === bestDist && bestEntity !== null && bySlot(s.entity, bestEntity) < 0)
        ) {
          bestDist = d;
          bestEntity = s.entity;
        }
      }
      expect(index.nearest(x, y, r, accept)).toBe(bestEntity);
    }

    for (const margin of [0, 6]) {
      const expectedPairs: [EntityId, EntityId][] = [];
      const sorted = [...specs].sort((a, b) => bySlot(a.entity, b.entity));
      for (let i = 0; i < sorted.length; i++) {
        for (let j = i + 1; j < sorted.length; j++) {
          const a = sorted[i]!;
          const b = sorted[j]!;
          const limit = a.r + b.r + margin;
          if ((a.x - b.x) ** 2 + (a.y - b.y) ** 2 <= limit * limit) {
            expectedPairs.push([a.entity, b.entity]);
          }
        }
      }
      const actualPairs: [EntityId, EntityId][] = [];
      index.forEachPair((a, b) => actualPairs.push([a, b]), margin);
      expect(actualPairs).toEqual(expectedPairs);
    }
  });

  test("query and pair order depends only on current circles, never insertion or update order", () => {
    const base: Spec[] = Array.from({ length: 120 }, (_, i) => ({
      entity: makeEntityId(i + 1, 1),
      x: ((i * 37) % 240) - 120,
      y: ((i * 53) % 200) - 100,
      r: 8 + (i % 9),
    }));

    const forward = new CircleIndex2D();
    for (const s of base) forward.set(s.entity, s.x, s.y, s.r);

    const mutated = new CircleIndex2D();
    const rng = createRng(99);
    const shuffled = [...base];
    for (let i = shuffled.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      [shuffled[i], shuffled[j]] = [shuffled[j]!, shuffled[i]!];
    }
    // Add extras that will be removed, insert at wrong places first, then move small & large batches.
    const extraA = makeEntityId(500, 2);
    const extraB = makeEntityId(501, 2);
    mutated.set(extraA, 0, 0, 50);
    for (const s of shuffled) mutated.set(s.entity, s.x + 400, s.y - 300, 2);
    mutated.set(extraB, 10, 10, 40);
    expect(mutated.overlapCircle(0, 0, 60)).toContain(extraA);

    // Move first 5 entries (stays on loose path) and query, then move the rest (triggers rebuild) and remove extras.
    for (let i = 0; i < 5; i++) {
      const s = shuffled[i]!;
      mutated.set(s.entity, s.x, s.y, s.r);
    }
    mutated.overlapCircle(0, 0, 50);
    for (let i = 5; i < shuffled.length; i++) {
      const s = shuffled[i]!;
      mutated.set(s.entity, s.x, s.y, s.r);
    }
    expect(mutated.remove(extraA)).toBe(true);
    expect(mutated.remove(extraB)).toBe(true);
    expect(mutated.remove(extraB)).toBe(false);
    expect(mutated.size).toBe(forward.size);

    for (let q = 0; q < 40; q++) {
      const x = (q - 20) * 7;
      const y = ((q * 13) % 160) - 80;
      expect(mutated.overlapCircle(x, y, 45)).toEqual(forward.overlapCircle(x, y, 45));
      expect(mutated.nearest(x, y, 80)).toBe(forward.nearest(x, y, 80));
    }

    const pairsA: number[] = [];
    const pairsB: number[] = [];
    forward.forEachPair((a, b) => pairsA.push(a, b));
    mutated.forEachPair((a, b) => pairsB.push(a, b));
    expect(xxHash32Words(Uint32Array.from(pairsB))).toBe(xxHash32Words(Uint32Array.from(pairsA)));

    // Equidistant circles break ties by smallest entity slot.
    const ties = new CircleIndex2D();
    const high = makeEntityId(20, 1);
    const low = makeEntityId(5, 3);
    ties.set(high, 10, 0, 4);
    ties.set(low, -10, 0, 4);
    expect(ties.nearest(0, 0, 20)).toBe(low);

    // Updating a slot with a newer generation replaces the stale generation handle cleanly.
    const nextGen = makeEntityId(5, 4);
    expect(ties.has(nextGen)).toBe(false);
    ties.set(nextGen, -10, 0, 4);
    expect(ties.has(low)).toBe(false);
    expect(ties.has(nextGen)).toBe(true);
    expect(ties.overlapCircle(0, 0, 20)).toEqual([nextGen, high]);
  });

  test("rejects null entities, non-finite coordinates and negative radii", () => {
    const index = new CircleIndex2D();
    const e = makeEntityId(1, 1);
    expect(() => index.set(NULL_ENTITY, 0, 0, 5)).toThrow("entity");
    expect(() => index.set(e, NaN, 0, 5)).toThrow("finite");
    expect(() => index.set(e, 0, Infinity, 5)).toThrow("finite");
    expect(() => index.set(e, 0, 0, -1)).toThrow("radius");
    expect(() => index.overlapCircle(0, 0, -0.1)).toThrow("radius");
    expect(() => index.overlapAabb(10, 0, 5, 10)).toThrow("bounds");
    expect(() => index.overlapSegment(0, 0, 10, 10, -1)).toThrow("radius");
    expect(() => index.nearest(0, 0, -1)).toThrow("maxDistance");
    expect(() => index.forEachPair(() => {}, -1)).toThrow("margin");
  });
});
