import { cellRandom } from "@takten/tilemap";

import type { Engine, EngineOptions, Shape, Simulation } from "./engine";

const SHAPES: Shape[] = [
  { kind: "circle", radius: 8 },
  { kind: "box", halfWidth: 8, halfHeight: 8 },
  { kind: "capsule", halfLength: 5, radius: 5 },
  { kind: "polygon", points: [-9, 6, 0, -9, 9, 6] },
];
const CELL = 16;
const CHUNK = 32;

/** Mulberry32 */
export function random(seed: number): () => number {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** `count` mixed bodies falling into a box. */
export function pile(
  engine: Engine,
  count: number,
  options: Partial<EngineOptions> = {},
  half = Math.sqrt(count) * 11.2,
): Simulation {
  const simulation = engine({ gravity: 980, sleep: false, ...options });
  const next = random(1);
  simulation.addBox(0, half + 20, half + 40, 20);
  simulation.addBox(0, -half - 20, half + 40, 20);
  simulation.addBox(-half - 20, 0, 20, half);
  simulation.addBox(half + 20, 0, 20, half);
  for (let i = 0; i < count; i++) {
    const x = (next() * 2 - 1) * (half - 20);
    const y = (next() * 2 - 1) * (half - 20);
    const velocity = { vx: next() * 300 - 150, vy: next() * 300 - 150 };
    simulation.addBody(x, y, SHAPES[i % SHAPES.length]!, velocity);
  }
  return simulation;
}

export interface Cave {
  /** Center and half size of the merged boxes per chunk of 32 x 32 cells. */
  readonly boxes: number[][][];
  /** x, y, vx, vy of 200 circles in free cells. */
  readonly bodies: number[][];
}

/** A cave of `size` x `size` cells of 16 px, from five rounds of cellular automaton. */
export function makeCave(size: number): Cave {
  let solid: Uint8Array = Uint8Array.from({ length: size * size }, (_, i) =>
    cellRandom(4, i % size, Math.floor(i / size)) < 0.47 ? 1 : 0,
  );
  const outside = (x: number, y: number) => x < 0 || y < 0 || x >= size || y >= size;
  const at = (x: number, y: number) => (outside(x, y) ? 1 : solid[y * size + x]!);
  for (let round = 0; round < 5; round++) {
    solid = solid.map((_, i) => {
      let count = 0;
      for (let k = 0; k < 9; k++) {
        count += at((i % size) + (k % 3) - 1, Math.floor(i / size) + Math.floor(k / 3) - 1);
      }
      return count >= 5 ? 1 : 0;
    });
  }

  const boxes: number[][][] = [];
  for (let top = 0; top < size; top += CHUNK) {
    for (let left = 0; left < size; left += CHUNK) {
      const isSolid = (x: number, y: number) =>
        x < CHUNK && y < CHUNK && !outside(left + x, top + y) && at(left + x, top + y) === 1;
      boxes.push(mergeBoxes(isSolid, left, top));
    }
  }

  const bodies: number[][] = [];
  for (let i = 0; bodies.length < 200; i++) {
    const x = Math.floor(cellRandom(7, i, 0) * size);
    const y = Math.floor(cellRandom(8, i, 0) * size);
    if (at(x, y) === 1) continue;
    const velocity = [1, 2].map((k) => 100 * (cellRandom(9, i, k) - 0.5));
    bodies.push([x * CELL + CELL / 2, y * CELL + CELL / 2, ...velocity]);
  }
  return { boxes, bodies };
}

type IsSolid = (x: number, y: number) => boolean;

function mergeBoxes(isSolid: IsSolid, left: number, top: number): number[][] {
  const used = new Set<number>();
  const free = (x: number, y: number) => isSolid(x, y) && !used.has(y * CHUNK + x);
  const boxes: number[][] = [];
  for (let y = 0; y < CHUNK; y++) {
    for (let x = 0; x < CHUNK; x++) {
      if (!free(x, y)) continue;
      let width = 1;
      while (free(x + width, y)) width++;
      const rowIsFree = (row: number) => {
        for (let i = 0; i < width; i++) if (!free(x + i, row)) return false;
        return true;
      };
      let height = 1;
      while (rowIsFree(y + height)) height++;
      for (let j = 0; j < height; j++) {
        for (let i = 0; i < width; i++) used.add((y + j) * CHUNK + x + i);
      }
      const [halfWidth, halfHeight] = [(width * CELL) / 2, (height * CELL) / 2];
      const center = [(left + x) * CELL + halfWidth, (top + y) * CELL + halfHeight];
      boxes.push([...center, halfWidth, halfHeight]);
    }
  }
  return boxes;
}

export interface CaveSimulation extends Simulation {
  /** Ids of the boxes per chunk. */
  readonly chunks: number[][];
}

export function addCave(engine: Engine, cave: Cave): CaveSimulation {
  const statics = cave.boxes.flat().length;
  const simulation = engine({ gravity: 0, sleep: false, maxEntities: statics + 512 });
  const addBox = ([x, y, width, height]: number[]) => simulation.addBox(x!, y!, width!, height!);
  const chunks = cave.boxes.map((boxes) => boxes.map(addBox));
  for (const [x, y, vx, vy] of cave.bodies) {
    simulation.addBody(x!, y!, { kind: "circle", radius: 6 }, { vx, vy });
  }
  return Object.assign(simulation, { chunks });
}

export function median(values: readonly number[]): number {
  return [...values].sort((a, b) => a - b)[values.length >> 1]!;
}

export function milliseconds(run: () => void): number {
  const start = performance.now();
  run();
  return performance.now() - start;
}
