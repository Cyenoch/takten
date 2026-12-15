import { SYMMETRIES, type TileSymmetry } from "@takten/procgen/tilemap";
import {
  EMPTY,
  formatCell,
  packCell,
  unpackCell,
  type Pattern,
  type TileSet,
} from "@takten/tilemap";

import type { EditorService } from "../../client/api";
import { standingAlone } from "./cells";
import { drawTile, picturesOf, type Pictures } from "./mapPicture";

/** The most similar first. */
const BY_SIZE = (Object.keys(SYMMETRIES) as TileSymmetry[]).sort(
  (a, b) => SYMMETRIES[b].length - SYMMETRIES[a].length,
);

/** Pictures are compared at this size, where grains and scratches don't count. */
const SIDE = 12;
/** Average difference per channel, of 255, up to which two pictures look the same. */
const ALIKE = 9;

function pixelsOf(
  context: CanvasRenderingContext2D,
  tileset: TileSet,
  images: Pictures,
  cell: number,
): Uint8ClampedArray {
  const { width, height } = tileset.grid;
  context.setTransform(1, 0, 0, 1, 0, 0);
  context.clearRect(0, 0, SIDE, SIDE);
  drawTile(context, tileset, images, cell, width / 2, height / 2, SIDE / width);
  return context.getImageData(0, 0, SIDE, SIDE).data;
}

const isBorder = (pixel: number): boolean => {
  const [x, y] = [pixel % SIDE, Math.floor(pixel / SIDE)];
  return x === 0 || y === 0 || x === SIDE - 1 || y === SIDE - 1;
};

function isAlike(a: Uint8ClampedArray, b: Uint8ClampedArray, part = (_pixel: number) => true) {
  let sum = 0;
  let count = 0;
  for (let i = 0; i < a.length; i++) {
    if (!part(i >> 2)) continue;
    // What is transparent has no color.
    const weight = i % 4 === 3 ? 1 : ((a[i | 3] as number) + (b[i | 3] as number)) / 510;
    sum += Math.abs((a[i] as number) - (b[i] as number)) * weight;
    count++;
  }
  return sum / count < ALIKE;
}

/** Whether somebody turned or mirrored a tile. */
export const hasTurned = (cells: Iterable<number>): boolean =>
  [...cells].some((cell) => cell !== EMPTY && unpackCell(cell).transform !== 0);

/**
 * What each tile of painted samples looks like when it is turned. Something that stands on the ground and that nobody
 * turned, such as a house, is meant to stay so: what is around it or its border is the same on all sides, unlike that of
 * a road.
 */
export async function symmetriesOf(
  editor: EditorService,
  tileset: TileSet,
  samples: readonly Pattern[],
): Promise<Readonly<Record<string, TileSymmetry>>> {
  const alone = standingAlone(samples);
  const turns = new Map<number, Set<number>>();
  for (const cell of samples.flatMap((sample) => Array.from(sample.cells))) {
    if (cell === EMPTY) continue;
    const { transform, ...ref } = unpackCell(cell);
    const plain = packCell({ ...ref, transform: 0 });
    const list = turns.get(plain);
    if (list) list.add(transform);
    else turns.set(plain, new Set([transform]));
  }
  const images = await picturesOf(editor, tileset);
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = SIDE;
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) throw new Error("[wfc] the browser has no 2D canvas");
  const symmetryOf = (plain: number, isTurned: boolean): TileSymmetry | null => {
    if (!isTurned && alone.has(plain)) return "all";
    const pictures = SYMMETRIES.all.map((transform) =>
      pixelsOf(context, tileset, images, packCell({ ...unpackCell(plain), transform })),
    );
    const [own] = pictures as [Uint8ClampedArray];
    if (!isTurned && pictures.every((other) => isAlike(own, other, isBorder))) return "all";
    const isSame = (transform: number) => isAlike(own, pictures[transform] as Uint8ClampedArray);
    return BY_SIZE.find((name) => SYMMETRIES[name].every(isSame)) ?? null;
  };
  return Object.fromEntries(
    [...turns].flatMap(([plain, used]) => {
      const how = symmetryOf(
        plain,
        [...used].some((transform) => transform !== 0),
      );
      return how ? [[formatCell(plain), how] as const] : [];
    }),
  );
}
