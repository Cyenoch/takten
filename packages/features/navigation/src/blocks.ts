import { xxHash32Words } from "@takten/math";

import type { LinkEnds } from "./surroundings";

/** Squares of the map along each axis that are told apart; on a larger map, places this far from each other share one. */
export const BLOCKS_PER_SIDE = 64;
export const BLOCKS = BLOCKS_PER_SIDE ** 2;
/** The first half records directed links. The second half holds mesh ground and cuts. */
const TERRAIN = BLOCKS / 2;
/** Around a line, the squares this close count as well, as a part of their size. */
const MARGIN = 1e-3;

/** Where a square lies: its column and row. */
export interface Block {
  readonly col: number;
  readonly row: number;
  readonly floor?: number;
}

/** A link in one direction, with the points of the map at its ends. */
export interface ConnectedLink {
  readonly link: LinkEnds;
  readonly fromX: number;
  readonly fromY: number;
  readonly fromFloor: number;
  readonly toX: number;
  readonly toY: number;
  readonly toFloor: number;
  /** Toll and travel between the attached endpoints, in world units. */
  readonly cost: number;
}

/**
 * A number for every square of the map, so that a step can tell from the Arena alone where the map has changed since the
 * last one. The numbers are sums over what is in a square, so they can be kept up to date piece by piece.
 */
export class MapBlocks {
  readonly hash = new Uint32Array(BLOCKS);
  /** Changes that can open a route, independent of the net area of each block. */
  readonly open = new Uint32Array(BLOCKS);
  size = 1;
  originX = 0;
  originY = 0;
  floorRows = 0;

  /** A grid records effective areas cell by cell at the steering boundary. */
  constructor(readonly ground?: { reset(): void; record(block: number): boolean }) {}

  static at(col: number, row: number): number {
    return (row & (BLOCKS_PER_SIDE - 1)) * BLOCKS_PER_SIDE + (col & (BLOCKS_PER_SIDE - 1));
  }

  index(col: number, row: number, floor: number): number {
    return MapBlocks.at(col, row + floor * this.floorRows);
  }

  /** Adds something, or with a `sign` of -1 takes it out again. */
  add(block: number, hash: number, sign: 1 | -1): void {
    this.hash[block] = (this.hash[block] as number) + sign * hash;
  }

  /** Counts a link at both of its ends. */
  addLink(l: ConnectedLink, salt: number, sign: 1 | -1): void {
    const { size, originX, originY } = this;
    const { fromX, fromY, fromFloor, toX, toY, toFloor } = l;
    const numbers = [
      l.link.entity,
      l.link.layers,
      fromX,
      fromY,
      fromFloor,
      toX,
      toY,
      toFloor,
      l.cost,
      salt,
    ];
    const hash = xxHash32Words(new Uint32Array(Float64Array.from(numbers).buffer));
    const at = (x: number, y: number, floor: number) =>
      this.index(Math.floor((x - originX) / size), Math.floor((y - originY) / size), floor);
    this.add(at(fromX, fromY, fromFloor), hash, sign);
    this.add(at(toX, toY, toFloor), hash, sign);
    const slot = hash % TERRAIN;
    this.open[slot] = this.open[slot]! + sign * hash;
  }

  resetShapes(): void {
    this.open.fill(0, TERRAIN);
  }

  addShape(hash: number, hole: boolean): void {
    const slot = hole ? TERRAIN + 1 + (hash % (BLOCKS - TERRAIN - 1)) : TERRAIN;
    this.open[slot] = Math.imul(this.open[slot]! ^ hash, 0x01000193) || 1;
  }

  /** Removing links and adding holes only close routes. Changed shared slots need a recheck. */
  mayOpen(previous: Uint32Array): boolean {
    return previous.some((old, slot) => {
      const now = this.open[slot];
      if (old === now) return false;
      if (slot < TERRAIN) return now !== 0;
      return slot === TERRAIN || old !== 0;
    });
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
    floor = 0,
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
        if (marked[this.index(col, row, floor)] !== 0) return true;
      }
    }
    return false;
  }
}
