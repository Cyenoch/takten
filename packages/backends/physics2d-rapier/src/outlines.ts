import { BLOCK, blockKey, outlineOf, type Outline } from "./blocks";
import { aroundCorners, type Solid } from "./corners";
import { FLUSH, coverByCorners, exposed, type Interval, type Side } from "./covers";

/** Static colliders over more blocks are always in the simulated world. */
const MAX_BLOCKS = 64;

export interface Bounds {
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;
}

export const overlap = (a: Bounds, b: Bounds): boolean =>
  a.minX - FLUSH <= b.maxX &&
  b.minX - FLUSH <= a.maxX &&
  a.minY - FLUSH <= b.maxY &&
  b.minY - FLUSH <= a.maxY;

/** What else hides sides of static colliders, and has sides that they hide. */
export interface Neighbour {
  /** Returns what covers the sides of a piece. */
  coversFor(piece: Piece): (side: Side) => readonly Interval[];
  /** Returns what has a corner at a point: ground, and `pieces` of the same group. */
  solidsFor(piece: Piece, pieces: readonly Piece[]): (x: number, y: number) => readonly Solid[];
  /** A box or polygon came, went or changed there. */
  disturb(bounds: Bounds): void;
}

/** A static collider where it stands. */
export interface Piece extends Bounds {
  readonly slot: number;
  /** Corners of a box or polygon, clockwise on the screen; undefined for other shapes. */
  readonly corners?: readonly number[];
  /** Only pieces of the same group hide each other's sides. */
  readonly group: string;
}

/**
 * All static colliders, by the blocks they stand in. Derived from the components. Boxes and polygons are in the simulated
 * world as outlines without the sides where they meet: bodies would catch on those.
 */
export class Outlines {
  private readonly pieces = new Map<number, Piece>();
  private readonly blocks = new Map<number, Set<number>>();
  private readonly big = new Set<number>();
  private readonly known = new Map<number, Outline>();
  /** Slots whose outline may be another one now. Cleared by who looks at them. */
  readonly changed = new Set<number>();
  private neighbour: Neighbour | undefined;

  connect(neighbour: Neighbour): void {
    this.neighbour = neighbour;
  }

  get(slot: number): Piece | undefined {
    return this.pieces.get(slot);
  }

  set(piece: Piece): void {
    this.remove(piece.slot);
    const { slot } = piece;
    this.pieces.set(slot, piece);
    const blocks = this.blocksOf(piece);
    if (!blocks) this.big.add(slot);
    for (const key of blocks ?? []) {
      const block = this.blocks.get(key);
      if (block) block.add(slot);
      else this.blocks.set(key, new Set([slot]));
    }
    this.disturb(piece);
  }

  remove(slot: number): void {
    const piece = this.pieces.get(slot);
    if (!piece) return;
    this.disturb(piece);
    this.pieces.delete(slot);
    this.big.delete(slot);
    for (const key of this.blocksOf(piece) ?? []) {
      const block = this.blocks.get(key)!;
      block.delete(slot);
      if (block.size === 0) this.blocks.delete(key);
    }
  }

  slots(): IterableIterator<number> {
    return this.pieces.keys();
  }

  inBlock(key: number): Iterable<number> {
    return this.blocks.get(key) ?? [];
  }

  /** Undefined for a piece that is everywhere. */
  blocksOf({ minX, minY, maxX, maxY }: Bounds): number[] | undefined {
    const [x0, x1] = [Math.floor(minX / BLOCK), Math.floor(maxX / BLOCK)];
    const [y0, y1] = [Math.floor(minY / BLOCK), Math.floor(maxY / BLOCK)];
    if ((x1 - x0 + 1) * (y1 - y0 + 1) > MAX_BLOCKS) return undefined;
    const keys: number[] = [];
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) keys.push(blockKey(x, y));
    return keys;
  }

  outline(slot: number): Outline {
    let outline = this.known.get(slot);
    if (!outline) {
      outline = this.build(this.pieces.get(slot)!);
      this.known.set(slot, outline);
    }
    return outline;
  }

  private disturb(piece: Piece): void {
    this.forget(piece.slot);
    if (!piece.corners) return;
    for (const { slot } of this.near(piece)) this.forget(slot);
    this.neighbour?.disturb(piece);
  }

  /** Something that may hide sides came, went or changed there. */
  disturbNear(bounds: Bounds): void {
    for (const { slot } of this.near(bounds)) this.forget(slot);
  }

  private forget(slot: number): void {
    this.known.delete(slot);
    this.changed.add(slot);
  }

  /** The boxes and polygons there. */
  near(bounds: Bounds): Piece[] {
    const blocks = this.blocksOf(bounds);
    const slots = new Set(this.big);
    if (blocks) for (const key of blocks) for (const slot of this.inBlock(key)) slots.add(slot);
    const found: Piece[] = [];
    for (const slot of blocks ? slots : this.pieces.keys()) {
      const piece = this.pieces.get(slot)!;
      if (piece.corners && overlap(piece, bounds)) found.push(piece);
    }
    return found;
  }

  private build(piece: Piece): Outline {
    const corners = piece.corners!;
    const pieces = this.near(piece).filter((other) => other.group === piece.group);
    const around = pieces.filter((other) => other !== piece);
    const coversOf = this.neighbour?.coversFor(piece);
    const segments: number[] = [];
    for (let k = 0; k < corners.length; k += 2) {
      const [x, y] = [corners[k]!, corners[k + 1]!];
      const next = (k + 2) % corners.length;
      const [ex, ey] = [corners[next]! - x, corners[next + 1]! - y];
      const length = Math.sqrt(ex * ex + ey * ey);
      const side = { x, y, ex, ey, nx: ey / length, ny: -ex / length };
      const covers = [
        ...around.flatMap((other) => {
          const cover = coverByCorners(other.corners!, side);
          return cover ? [cover] : [];
        }),
        ...(coversOf?.(side) ?? []),
      ];
      for (const [from, to] of exposed(side, covers)) {
        segments.push(x + from * ex, y + from * ey, to === 1 ? corners[next]! : x + to * ex);
        segments.push(to === 1 ? corners[next + 1]! : y + to * ey);
      }
    }
    const solidsAt = this.neighbour?.solidsFor(piece, pieces);
    return outlineOf(solidsAt ? aroundCorners(segments, solidsAt) : segments);
  }
}
