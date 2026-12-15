import type { Box, PreparedShape } from "./bake";
import { regionKey } from "./map";

/** Shapes that come and go together. An unchanged piece is the same object. */
export interface Piece extends Box {
  readonly shapes: readonly PreparedShape[];
  /** Its place among all: where shapes overlap, the last one counts. */
  order: number;
}

export function pieceOf(shapes: readonly PreparedShape[]): Piece {
  return {
    shapes,
    order: 0,
    x0: Math.min(...shapes.map((s) => s.x0)),
    y0: Math.min(...shapes.map((s) => s.y0)),
    x1: Math.max(...shapes.map((s) => s.x1)),
    y1: Math.max(...shapes.map((s) => s.y1)),
  };
}

/** More regions than this would be a mistake in the numbers. */
const MAX_REGIONS = 1 << 18;

/** All pieces of ground, and which of them are close to a region. */
export class Ground {
  private pieces: readonly Piece[] = [];
  private readonly byRegion = new Map<number, Piece[]>();

  constructor(
    private readonly regionSize: number,
    /** How far around a region its mesh depends on the ground, for the largest body. */
    private readonly reach: number,
  ) {}

  /** Replaces the pieces. Returns those that came, went or changed places. */
  update(next: readonly Piece[]): Set<Piece> {
    const before = this.pieces;
    const changed = new Set<Piece>();
    let first = 0;
    const shorter = Math.min(before.length, next.length);
    while (first < shorter && before[first] === next[first]) first++;
    let cut = 0;
    while (
      cut < shorter - first &&
      before[before.length - 1 - cut] === next[next.length - 1 - cut]
    ) {
      cut++;
    }
    const places = new Map<Piece, number>();
    for (let i = first; i < before.length - cut; i++) places.set(before[i] as Piece, i);
    const came: Piece[] = [];
    let last = -1;
    for (let i = first; i < next.length - cut; i++) {
      const piece = next[i] as Piece;
      const place = places.get(piece);
      places.delete(piece);
      if (place === undefined) came.push(piece);
      else if (place > last) last = place;
      else changed.add(piece);
    }
    // What may throw comes first.
    for (const piece of came) this.checkSize(piece);
    // Most edits replace pieces in their place; touching all of them would take longer than the rest.
    const end = before.length === next.length ? next.length - cut : next.length;
    for (let i = first; i < end; i++) (next[i] as Piece).order = i;
    this.pieces = next;
    for (const piece of places.keys()) {
      changed.add(piece);
      this.eachRegion(piece, this.reach, (key) => {
        const near = this.byRegion.get(key) as Piece[];
        near.splice(near.indexOf(piece), 1);
        if (near.length === 0) this.byRegion.delete(key);
      });
    }
    for (const piece of came) {
      changed.add(piece);
      this.eachRegion(piece, this.reach, (key) => {
        const near = this.byRegion.get(key);
        if (near === undefined) this.byRegion.set(key, [piece]);
        else near.push(piece);
      });
    }
    return changed;
  }

  private checkSize({ shapes, x0, y0, x1, y1 }: Piece): void {
    if (shapes.length === 0) return;
    const { regionSize: size } = this;
    if (((x1 - x0) / size) * ((y1 - y0) / size) <= MAX_REGIONS) return;
    throw new Error(
      `[navigation] ground from (${x0}, ${y0}) to (${x1}, ${y1}) is too large for regions of ${size}; set a larger regionSize in meshNavigation()`,
    );
  }

  /** Calls `visit` for every region whose mesh depends on a box. */
  eachRegion({ x0, y0, x1, y1 }: Box, reach: number, visit: (key: number) => void): void {
    const { regionSize: size } = this;
    const lastCol = Math.floor((x1 + reach) / size);
    const lastRow = Math.floor((y1 + reach) / size);
    for (let row = Math.floor((y0 - reach) / size); row <= lastRow; row++) {
      for (let col = Math.floor((x0 - reach) / size); col <= lastCol; col++) {
        visit(regionKey(col, row));
      }
    }
  }

  /** Regions that have pieces within the reach of the largest body. */
  regions(): Iterable<number> {
    return this.byRegion.keys();
  }

  /** Shapes within `reach` of a region, in order. */
  near(key: number, region: Box, reach: number): PreparedShape[] {
    const pieces = this.byRegion.get(key) ?? [];
    return pieces
      .sort((a, b) => a.order - b.order)
      .flatMap((p) => p.shapes)
      .filter(
        (s) =>
          s.x0 <= region.x1 + reach &&
          s.x1 >= region.x0 - reach &&
          s.y0 <= region.y1 + reach &&
          s.y1 >= region.y0 - reach,
      );
  }
}
