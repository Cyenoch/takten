import { cellRandom, CHUNK_SIZE, parseCell, type TilemapGenerator } from "@takten/tilemap";

const tree = parseCell("1:5,0");
const grass = parseCell("1:0,0");

/** Rows of trees interrupted by clearings and a path along the x axis. */
const orchard: TilemapGenerator<number> = {
  version: 1,
  options: (r) => r.only("density").at("density").number(0, 1),
  create:
    ({ seed, options: density }) =>
    (_layer, cx, cy) =>
      Uint32Array.from({ length: CHUNK_SIZE * CHUNK_SIZE }, (_, index) => {
        const x = cx * CHUNK_SIZE + (index % CHUNK_SIZE);
        const y = cy * CHUNK_SIZE + Math.floor(index / CHUNK_SIZE);
        return y !== 0 && x % 2 === 0 && cellRandom(seed, x, y) < density ? tree : grass;
      }),
};

export const generators = { orchard };
