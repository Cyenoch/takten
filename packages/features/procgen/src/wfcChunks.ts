import type { Rect } from "@takten/math";

import { createChunks, type Chunks } from "./chunks";
import type { Grid } from "./grid";
import { check } from "./result";
import { subSeed } from "./seed";
import type { Steps } from "./steps";
import { regenerateRegionSteps, waveFunctionCollapse, type WfcSource } from "./wfc";
import { modelOf } from "./wfcModel";

export type WfcChunksOptions<T extends string> = WfcSource<T> & {
  readonly seed: number;
  /** Cells along a side of a chunk. Default 32, as the chunks of a tile map. */
  readonly size?: number;
  /** As for `waveFunctionCollapse`, in cells of the world. It must depend only on its arguments. */
  readonly weightAt?: (tile: T, x: number, y: number) => number;
  /** Cells along a side of the blocks the world is solved in, even. Default 24. */
  readonly block?: number;
  /** As for `createChunks`. */
  readonly keep?: number;
};

export interface WfcChunks<T extends string> extends Chunks<Grid> {
  /** Cells of the chunks are indices into this. */
  readonly tiles: readonly T[];
  /** Blocks solved so far, and those of them that kept what was there because nothing else was found. */
  readonly blocks: { readonly solved: number; readonly kept: number };
}

/** Each layer is shifted by half a block, so that it covers the strips that the ones before it left. */
const SHIFTS = [
  [0, 0],
  [1, 0],
  [0, 1],
  [1, 1],
] as const;

/**
 * An endless world that follows the rules everywhere, also across the borders of chunks. It starts as a small map that
 * repeats, and four layers of blocks are made again in it, one after the other. The blocks of a layer are so far apart
 * that none changes what another has to fit, so a chunk depends on a few blocks around it and not on the order of visits.
 * A block for which nothing is found keeps what was there, which fits too: a chunk never fails.
 *
 * Throws if the rules allow no map of `block` x `block` cells that repeats. That does not depend on the seed.
 */
export function wfcChunks<const T extends string>(options: WfcChunksOptions<T>): WfcChunks<T> {
  const { seed, size = 32, block = 24, weightAt, keep = 256 } = options;
  for (const whole of ["constraints", "allow", "edges", "onlyAtEdges", "accept"] as const) {
    const value = (options as { readonly [K in typeof whole]?: unknown })[whole];
    if (value === undefined || (Array.isArray(value) && value.length === 0)) continue;
    throw new Error(
      `[procgen] wfcChunks cannot keep \`${whole}\`: an endless map is never looked at as a whole. It can have rules and \`weightAt\``,
    );
  }
  const gap = Math.max(1, modelOf(options).size - 1);
  check("size", size, 1, 4096);
  check("block", block, 4 * gap, 256);
  if (block % 2 !== 0) throw new RangeError(`[procgen] block must be even, got ${block}`);
  const ground = waveFunctionCollapse({
    ...options,
    // The same for every world, so that rules work with all seeds or with none.
    seed: 1,
    weightAt: undefined,
    width: block,
    height: block,
    periodic: true,
  } as Parameters<typeof waveFunctionCollapse<T>>[0]);
  if (!ground.ok) {
    throw new Error(
      `[procgen] wfcChunks needs a map of ${block}x${block} cells that repeats; try another \`block\`: ${ground.message}`,
    );
  }
  const { tiles, grid: repeating } = ground;
  const side = block - gap;
  const blocks = { solved: 0, kept: 0 };
  const layers: Chunks<Grid>[] = [];

  /** The cells of an area after the first `count` layers. */
  function* readSteps({ x, y, width, height }: Rect, count: number): Steps<Grid> {
    const cells = new Uint8Array(width * height);
    const wrap = (v: number) => ((v % block) + block) % block;
    for (let dy = 0; dy < height; dy++) {
      const row = wrap(y + dy) * block;
      for (let dx = 0; dx < width; dx++) {
        cells[dy * width + dx] = repeating.cells[row + wrap(x + dx)] as number;
      }
    }
    for (let layer = 0; layer < count; layer++) {
      const [left, top] = shiftOf(layer);
      for (let j = Math.floor((y - top) / block); j * block + top < y + height; j++) {
        for (let i = Math.floor((x - left) / block); i * block + left < x + width; i++) {
          const [fromX, fromY] = [i * block + left - x, j * block + top - y];
          // The area may begin in the strip after the block.
          if (fromX + side <= 0 || fromY + side <= 0) continue;
          const made = yield* (layers[layer] as Chunks<Grid>).getSteps(i, j);
          for (let dy = Math.max(0, fromY); dy < Math.min(height, fromY + side); dy++) {
            for (let dx = Math.max(0, fromX); dx < Math.min(width, fromX + side); dx++) {
              cells[dy * width + dx] = made.cells[(dy - fromY) * side + dx - fromX] as number;
            }
          }
        }
      }
    }
    return { width, height, cells };
  }

  function* blockSteps(layer: number, i: number, j: number): Steps<Grid> {
    const [left, top] = shiftOf(layer);
    const [x, y] = [i * block + left - gap, j * block + top - gap];
    const around = side + 2 * gap;
    const before = yield* readSteps({ x, y, width: around, height: around }, layer);
    const result = yield* regenerateRegionSteps<T>({
      ...options,
      seed: subSeed(seed, "wfc", layer, i, j),
      grid: before,
      region: { x: gap, y: gap, width: side, height: side },
      weightAt: weightAt && ((tile: T, dx: number, dy: number) => weightAt(tile, x + dx, y + dy)),
    } as Parameters<typeof regenerateRegionSteps<T>>[0]);
    blocks.solved++;
    if (!result.ok) blocks.kept++;
    const { cells } = result.ok ? result.grid : before;
    const own = new Uint8Array(side * side);
    for (let dy = 0; dy < side; dy++) {
      const from = (dy + gap) * around + gap;
      own.set(cells.subarray(from, from + side), dy * side);
    }
    return { width: side, height: side, cells: own };
  }

  const shiftOf = (layer: number) => {
    const [right, down] = SHIFTS[layer] as (typeof SHIFTS)[number];
    return [(right * block) / 2, (down * block) / 2] as const;
  };
  SHIFTS.forEach((_, layer) => {
    layers.push(
      createChunks({
        seed,
        size: block,
        keep: Math.min(1e6, Math.ceil(keep * (size / block) ** 2) + 64),
        generate: ({ cx, cy }) => blockSteps(layer, cx, cy),
      }),
    );
  });
  const chunks = createChunks({
    seed,
    size,
    keep,
    generate: ({ area }) => readSteps(area, SHIFTS.length),
  });
  return { ...chunks, tiles, blocks };
}
