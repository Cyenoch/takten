import type { CommandCall } from "@takten/commands";

import { t } from "../../client/messages";
import { MAP_SUFFIX } from "./model";

interface Painted {
  readonly file: string;
  readonly layer: string;
  readonly rows: readonly { readonly x: number; readonly y: number; readonly tiles: string }[];
}

/** Cells in a row of the command, where `12*` stands before a tile that repeats. */
const lengthOf = (tiles: string) =>
  tiles.split(" ").reduce((sum, tile) => sum + (tile.includes("*") ? parseInt(tile, 10) : 1), 0);

/** Where somebody painted, or which layer moved or was deleted. */
export function describePainting(commands: readonly CommandCall[]): string | null {
  const [only, ...others] = commands;
  if (!only || others.length > 0) return null;
  if (only.name === "tilemap.moveLayer") {
    const { file, from, to } = only.input as unknown as {
      readonly file: string;
      readonly from: number;
      readonly to: number;
    };
    const name = file.slice(file.lastIndexOf("/") + 1, -MAP_SUFFIX.length);
    return t.tilemap.movedLayer(name, from, to);
  }
  if (only.name === "tilemap.deleteLayer") {
    const { file, index } = only.input as unknown as {
      readonly file: string;
      readonly index: number;
    };
    const name = file.slice(file.lastIndexOf("/") + 1, -MAP_SUFFIX.length);
    return t.tilemap.deletedLayer(name, index);
  }
  if (only.name !== "tilemap.paint" && only.name !== "tilemap.override") return null;
  const { file, layer, rows } = only.input as unknown as Painted;
  const runs = rows.map(({ x, y, tiles }) => ({ x, y, length: lengthOf(tiles) }));
  const cells = runs.reduce((sum, { length }) => sum + length, 0);
  const from = [Math.min(...runs.map(({ x }) => x)), Math.min(...runs.map(({ y }) => y))];
  const to = [
    Math.max(...runs.map(({ x, length }) => x + length - 1)),
    Math.max(...runs.map(({ y }) => y)),
  ];
  const name = file.slice(file.lastIndexOf("/") + 1, -MAP_SUFFIX.length);
  const text = ([x, y]: readonly number[]) => `(${x}, ${y})`;
  return t.tilemap.stroke(name, layer, text(from), cells === 1 ? null : text(to), cells);
}
