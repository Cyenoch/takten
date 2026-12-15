import { xxHash32Words } from "@takten/math";

import type { LinkEnds } from "./surroundings";

/** Squares of the map along each axis that are told apart; on a larger map, places this far from each other share one. */
export const BLOCKS_PER_SIDE = 64;
export const BLOCKS = BLOCKS_PER_SIDE ** 2;
/** Around a line, the squares this close count as well, as a part of their size. */
const MARGIN = 1e-3;

/** Where a square lies: its column and row. */
export interface Block {
  readonly col: number;
  readonly row: number;
}

/** A link in one direction, with the points of the map at its ends. */
export interface ConnectedLink {
  readonly link: LinkEnds;
  readonly fromX: number;
  readonly fromY: number;
  readonly toX: number;
  readonly toY: number;
  readonly cost: number;
}

/**
 * A number for every square of the map, so that a step can tell from the Arena alone where the map has changed since the
 * last one. The numbers are sums over what is in a square, so they can be kept up to date piece by piece.
 */
export class MapBlocks {
  readonly hash = new Uint32Array(BLOCKS);
  /** How much of it can be walked on, less for expensive ground. When it goes down, nothing has opened. */
  readonly open = new Uint32Array(BLOCKS);
  size = 1;
  originX = 0;
  originY = 0;

  static at(col: number, row: number): number {
    return (row & (BLOCKS_PER_SIDE - 1)) * BLOCKS_PER_SIDE + (col & (BLOCKS_PER_SIDE - 1));
  }

  /** Adds something, or with a `sign` of -1 takes it out again. */
  add(block: number, hash: number, open: number, sign: 1 | -1): void {
    this.hash[block] = (this.hash[block] as number) + sign * hash;
    this.open[block] = (this.open[block] as number) + sign * Math.round(open * 16);
  }

  /** Counts a link at both of its ends. */
  addLink(l: ConnectedLink, salt: number, sign: 1 | -1): void {
    const { size, originX, originY } = this;
    const { fromX, fromY, toX, toY } = l;
    const numbers = [l.link.entity, l.link.layers, fromX, fromY, toX, toY, l.cost, salt];
    const hash = xxHash32Words(new Uint32Array(Float64Array.from(numbers).buffer));
    const open = 1 + size / (1 + l.cost);
    const at = (x: number, y: number) =>
      MapBlocks.at(Math.floor((x - originX) / size), Math.floor((y - originY) / size));
    this.add(at(fromX, fromY), hash, open, sign);
    this.add(at(toX, toY), hash, open, sign);
  }

  version(seed: number): number {
    return xxHash32Words(this.hash, seed);
  }

  /** Whether a line passes through a square for which `marked` is not 0, or at most `reach` beside one. */
  touches(
    marked: Uint8Array,
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    reach: number,
  ): boolean {
    const { size, originX, originY } = this;
    const margin = MARGIN + reach / size;
    let ax = (x0 - originX) / size;
    let ay = (y0 - originY) / size;
    let bx = (x1 - originX) / size;
    let by = (y1 - originY) / size;
    if (ax > bx) [ax, ay, bx, by] = [bx, by, ax, ay];
    const slope = bx > ax ? (by - ay) / (bx - ax) : 0;
    const lastCol = Math.floor(bx + margin);
    for (let col = Math.floor(ax - margin); col <= lastCol; col++) {
      // The part of the line in this column.
      const from = Math.max(ax, col - margin);
      const to = Math.min(bx, col + 1 + margin);
      const y = bx > ax ? ay + slope * (from - ax) : ay;
      const end = bx > ax ? ay + slope * (to - ax) : by;
      const lastRow = Math.floor(Math.max(y, end) + margin);
      for (let row = Math.floor(Math.min(y, end) - margin); row <= lastRow; row++) {
        if (marked[MapBlocks.at(col, row)] !== 0) return true;
      }
    }
    return false;
  }
}
