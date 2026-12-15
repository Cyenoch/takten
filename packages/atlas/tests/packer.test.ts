import { describe, expect, test } from "bun:test";

import { maxRectsPacker, type PackInputRect, type PackerOptions } from "../src/pluginEntry";

function assertValidPacking(
  inputs: readonly PackInputRect[],
  pages: ReturnType<typeof maxRectsPacker.pack>,
  options: PackerOptions,
) {
  const placedIds = new Set<string>();
  for (const page of pages) {
    expect(page.width).toBeGreaterThan(0);
    expect(page.height).toBeGreaterThan(0);
    expect(page.width).toBeLessThanOrEqual(options.maxWidth);
    expect(page.height).toBeLessThanOrEqual(options.maxHeight);
    if (options.powerOfTwo) {
      expect(page.width & (page.width - 1)).toBe(0);
      expect(page.height & (page.height - 1)).toBe(0);
    }

    const boxes = page.rects.map((r) => {
      expect(placedIds.has(r.id)).toBe(false);
      placedIds.add(r.id);
      expect(r.x - options.extrude).toBeGreaterThanOrEqual(0);
      expect(r.y - options.extrude).toBeGreaterThanOrEqual(0);
      expect(r.x + r.width + options.extrude).toBeLessThanOrEqual(page.width);
      expect(r.y + r.height + options.extrude).toBeLessThanOrEqual(page.height);
      return {
        id: r.id,
        x0: r.x - options.extrude,
        y0: r.y - options.extrude,
        x1: r.x + r.width + options.extrude,
        y1: r.y + r.height + options.extrude,
      };
    });

    for (let i = 0; i < boxes.length; i++) {
      const a = boxes[i]!;
      for (let j = i + 1; j < boxes.length; j++) {
        const b = boxes[j]!;
        const sepX = a.x1 + options.padding <= b.x0 || b.x1 + options.padding <= a.x0;
        const sepY = a.y1 + options.padding <= b.y0 || b.y1 + options.padding <= a.y0;
        expect(sepX || sepY).toBe(true);
      }
    }
  }
  expect(placedIds.size).toBe(inputs.length);
}

describe("maxRectsPacker", () => {
  test("packs varied rectangles tightly with extrude + padding invariants and deterministic output", () => {
    const inputs: PackInputRect[] = [
      { id: "a", width: 120, height: 80 },
      { id: "b", width: 64, height: 64 },
      { id: "c", width: 200, height: 40 },
      { id: "d", width: 50, height: 140 },
      { id: "e", width: 96, height: 96 },
      { id: "f", width: 32, height: 32 },
      { id: "g", width: 18, height: 70 },
    ];
    const options: PackerOptions = {
      maxWidth: 1024,
      maxHeight: 1024,
      padding: 2,
      extrude: 1,
      powerOfTwo: false,
      heuristic: "best-short-side",
    };

    const pages = maxRectsPacker.pack(inputs, options);
    expect(pages.length).toBe(1);
    assertValidPacking(inputs, pages, options);
    expect(pages[0]!.width).toBeLessThan(512);
    expect(pages[0]!.height).toBeLessThan(512);
    expect(pages[0]!.occupancy).toBeGreaterThan(0.65);

    const shuffled = [...inputs].reverse();
    expect(maxRectsPacker.pack(shuffled, options)).toEqual(pages);
  });

  test("prefers near-square pages over 1:4 thin strips when areas are comparable", () => {
    const inputs: PackInputRect[] = [
      { id: "a", width: 256, height: 256 },
      { id: "b", width: 256, height: 256 },
      { id: "c", width: 256, height: 256 },
      { id: "d", width: 256, height: 256 },
    ];
    const options: PackerOptions = {
      maxWidth: 2048,
      maxHeight: 2048,
      padding: 2,
      extrude: 1,
      powerOfTwo: false,
      heuristic: "best-short-side",
    };
    const pages = maxRectsPacker.pack(inputs, options);
    expect(pages.length).toBe(1);
    expect(pages[0]!.width).toBe(518);
    expect(pages[0]!.height).toBe(518);
    assertValidPacking(inputs, pages, options);
  });

  test("splits into multiple pages automatically when maxSize is exceeded", () => {
    const inputs: PackInputRect[] = Array.from({ length: 12 }, (_, i) => ({
      id: `tile-${i}`,
      width: 60,
      height: 60,
    }));
    const options: PackerOptions = {
      maxWidth: 132,
      maxHeight: 132,
      padding: 2,
      extrude: 1,
      powerOfTwo: false,
      heuristic: "best-short-side",
    };

    const pages = maxRectsPacker.pack(inputs, options);
    expect(pages.length).toBe(3);
    assertValidPacking(inputs, pages, options);
    expect(pages.map((p) => p.pageIndex)).toEqual([0, 1, 2]);
  });

  test("strictly enforces powerOfTwo even when maxWidth/maxHeight are non-PoT across multiple pages", () => {
    const inputs: PackInputRect[] = [
      { id: "a", width: 40, height: 40 },
      { id: "b", width: 40, height: 40 },
      { id: "c", width: 40, height: 40 },
    ];
    const options: PackerOptions = {
      maxWidth: 100,
      maxHeight: 100,
      padding: 0,
      extrude: 0,
      powerOfTwo: true,
      heuristic: "bottom-left",
    };
    // Effective max PoT bound is 64x64 -> 1 tile per page, every page strictly 64x64
    const pages = maxRectsPacker.pack(inputs, options);
    expect(pages.length).toBe(3);
    for (const page of pages) {
      expect(page.width).toBe(64);
      expect(page.height).toBe(64);
    }
    assertValidPacking(inputs, pages, options);
  });

  test("honors powerOfTwo exact-boundary fit and zero padding/extrude 1x1 frames", () => {
    const exactOpts: PackerOptions = {
      maxWidth: 64,
      maxHeight: 64,
      padding: 4,
      extrude: 1,
      powerOfTwo: true,
      heuristic: "best-area",
    };
    const exactPages = maxRectsPacker.pack([{ id: "exact", width: 62, height: 62 }], exactOpts);
    expect(exactPages.length).toBe(1);
    expect([exactPages[0]!.width, exactPages[0]!.height]).toEqual([64, 64]);
    assertValidPacking([{ id: "exact", width: 62, height: 62 }], exactPages, exactOpts);

    const tinyOpts: PackerOptions = {
      maxWidth: 16,
      maxHeight: 16,
      padding: 0,
      extrude: 0,
      powerOfTwo: false,
      heuristic: "bottom-left",
    };
    const tinyInputs = [
      { id: "p1", width: 1, height: 1 },
      { id: "p2", width: 1, height: 1 },
    ];
    const tinyPages = maxRectsPacker.pack(tinyInputs, tinyOpts);
    expect(tinyPages.length).toBe(1);
    assertValidPacking(tinyInputs, tinyPages, tinyOpts);
  });

  test("throws clear error when a single frame exceeds maxSize", () => {
    const options: PackerOptions = {
      maxWidth: 64,
      maxHeight: 64,
      padding: 2,
      extrude: 1,
      powerOfTwo: false,
      heuristic: "best-short-side",
    };
    expect(() => maxRectsPacker.pack([{ id: "huge", width: 64, height: 32 }], options)).toThrow(
      /exceeds maxSize 64x64/,
    );
  });
});
