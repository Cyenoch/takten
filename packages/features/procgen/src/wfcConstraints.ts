import type { Vec2 } from "@takten/math";

import type { GridView } from "./grid";
import { check } from "./result";
import { DX, DY } from "./wfcModel";

export type WfcSide = "right" | "below" | "left" | "above";

/** How many cells have one of these tiles. */
export interface WfcCount<T extends string> {
  /** For messages. Default: what it asks for. */
  readonly name?: string;
  readonly count: readonly T[];
  /** Default 0. */
  readonly min?: number;
  /** Default: any number. */
  readonly max?: number;
}

/** A way from cell to cell over these tiles, for walking, roads or rivers. */
export interface WfcPath<T extends string> {
  /** For messages. Default: what it asks for. */
  readonly name?: string;
  /** Tiles that are open on every side, or the open sides of each: a way leads where both tiles are open. */
  readonly path: readonly T[] | Readonly<Partial<Record<T, readonly WfcSide[]>>>;
  /** Cells that have to be on one way. Without it, all cells with these tiles have to be connected. */
  readonly through?: readonly Readonly<Vec2>[];
}

export type WfcConstraint<T extends string = string> = WfcCount<T> | WfcPath<T>;

/** For a count: how many cells must have or can still have one of the tiles, and how many may or have to. */
export interface BrokenCount {
  readonly kind: "many" | "few";
  readonly cells: number;
  readonly limit: number;
}

/** Why a constraint cannot hold any more, and the cells that show it: none if it is about all of the map. */
export interface Broken {
  readonly constraint: string;
  readonly message: string;
  readonly cells: readonly Readonly<Vec2>[];
  readonly count?: BrokenCount;
}

/** The whole map a constraint is about. Cells outside of what is solved already have their tile. */
export interface Frame {
  readonly width: number;
  readonly height: number;
  readonly periodic: boolean;
  /** Tiles of cells that are not solved. */
  readonly grid?: GridView | undefined;
  /** Cells that have no tile at all, for a constraint. */
  readonly isIgnored?: (x: number, y: number) => boolean;
}

/** The cells that are solved, by their place in the frame. */
export interface FrameCells {
  /** Calls `visit` with each tile the cell can still have, until it returns false. */
  tiles(place: number, visit: (tile: number) => boolean): void;
  /** Removes the tiles that are 0 in `keep`. False when nothing is left. */
  keep(place: number, keep: Uint8Array): boolean;
}

export interface Constraint {
  readonly name: string;
  /** The cell can have other tiles than before. */
  update(place: number, cells: FrameCells): void;
  /** Removes what cannot be, given all cells. */
  narrow(cells: FrameCells): Broken | undefined;
}

const SIDES: readonly WfcSide[] = ["right", "below", "left", "above"];
const ALL_SIDES = 15;
/** Codes of tiles: the open sides, and this if the constraint is about the tile. */
const INCLUDED = 16;
const OTHER = 32;

const listed = (tiles: readonly string[]): string => {
  const some = tiles.slice(0, 4).map((tile) => `"${tile}"`);
  return tiles.length > 4 ? `${some.join(", ")} and ${tiles.length - 4} more` : some.join(", ");
};

export const placesText = (cells: readonly Readonly<Vec2>[]): string => {
  const some = cells.slice(0, 6).map(({ x, y }) => `(${x}, ${y})`);
  return cells.length > 6 ? `${some.join(", ")} and ${cells.length - 6} more` : some.join(", ");
};

/** What every cell can have, as a union of codes: `INCLUDED`, open sides, and `OTHER` if it can have another tile. */
abstract class CodedConstraint implements Constraint {
  protected readonly seen: Uint8Array;
  protected changed = true;
  /** All codes together: nothing more to find. */
  private readonly all: number;

  constructor(
    readonly name: string,
    protected readonly frame: Frame,
    protected readonly codes: Uint8Array,
  ) {
    const { width, height, grid } = frame;
    this.seen = new Uint8Array(width * height);
    this.all = codes.reduce((sum, code) => sum | code, 0);
    if (!grid) return;
    for (let place = 0; place < this.seen.length; place++) {
      const { x, y } = this.at(place);
      if (frame.isIgnored?.(x, y)) continue;
      this.set(place, codes[grid.cells[place] as number] as number);
    }
  }

  /**
   * Looks again only after a change. What is broken stays broken until a change: taking back a choice that did not touch
   * the cells it is about does not mend it.
   */
  narrow(cells: FrameCells): Broken | undefined {
    if (!this.changed) return undefined;
    const broken = this.check(cells);
    this.changed = broken !== undefined;
    return broken;
  }

  /** As `narrow`, after a change. */
  protected abstract check(cells: FrameCells): Broken | undefined;

  update(place: number, cells: FrameCells): void {
    let seen = 0;
    cells.tiles(place, (tile) => {
      seen |= this.codes[tile] as number;
      return seen !== this.all;
    });
    if (seen !== this.seen[place]) this.set(place, seen);
  }

  protected set(place: number, seen: number): void {
    this.seen[place] = seen;
    this.changed = true;
  }

  protected at(place: number): Vec2 {
    const x = place % this.frame.width;
    return { x, y: (place - x) / this.frame.width };
  }

  protected broken(message: string, cells: readonly Vec2[]): Broken {
    return { constraint: this.name, message, cells };
  }

  protected tilesWith(wanted: (code: number) => boolean): Uint8Array {
    return Uint8Array.from(this.codes, (code) => (wanted(code) ? 1 : 0));
  }
}

class CountConstraint extends CodedConstraint {
  /** Cells that can have, and that must have, one of the tiles. */
  private can = 0;
  private must = 0;
  private readonly included = this.tilesWith((code) => (code & INCLUDED) !== 0);
  private readonly others = this.tilesWith((code) => (code & INCLUDED) === 0);

  constructor(
    name: string,
    frame: Frame,
    codes: Uint8Array,
    private readonly min: number,
    private readonly max: number,
  ) {
    super(name, frame, codes);
    this.can = this.seen.filter((seen) => seen & INCLUDED).length;
    this.must = this.seen.filter((seen) => seen === INCLUDED).length;
  }

  protected override set(place: number, seen: number): void {
    const before = this.seen[place] as number;
    this.can += (seen & INCLUDED ? 1 : 0) - (before & INCLUDED ? 1 : 0);
    this.must += (seen === INCLUDED ? 1 : 0) - (before === INCLUDED ? 1 : 0);
    super.set(place, seen);
  }

  protected check(cells: FrameCells): Broken | undefined {
    const { min, max, can, must } = this;
    if (must > max) {
      const places = this.places((seen) => seen === INCLUDED);
      return {
        ...this.broken(`${must} cells must have it, at most ${max} may`, places),
        count: { kind: "many", cells: must, limit: max },
      };
    }
    if (can < min) {
      return {
        ...this.broken(`only ${can} cells can still have it, at least ${min} must`, []),
        count: { kind: "few", cells: can, limit: min },
      };
    }
    if (can === must || (must < max && can > min)) return undefined;
    const keep = must === max ? this.others : this.included;
    for (let place = 0; place < this.seen.length; place++) {
      if (this.seen[place] !== (INCLUDED | OTHER) || cells.keep(place, keep)) continue;
      return this.broken("nothing fits at a cell that it decides", [this.at(place)]);
    }
    return undefined;
  }

  private places(wanted: (seen: number) => boolean): Vec2[] {
    const found: Vec2[] = [];
    this.seen.forEach((seen, place) => {
      if (wanted(seen)) found.push(this.at(place));
    });
    return found;
  }
}

/**
 * Looks at all ways that are still possible. Cells and crossings that every way between two needed cells uses have to stay
 * open (articulation points and bridges, Tarjan).
 */
class PathConstraint extends CodedConstraint {
  private readonly neighbours: Int32Array;
  private readonly order: Int32Array;
  private readonly low: Int32Array;
  private readonly parent: Int32Array;
  /** Side by which a cell was reached, and the next one to look at. */
  private readonly via: Int8Array;
  private readonly next: Uint8Array;
  /** Needed cells reached from here. */
  private readonly below: Int32Array;
  /** Sides that have to be open, and `INCLUDED` for the cell itself. */
  private readonly forced: Uint8Array;
  private readonly closed = this.tilesWith((code) => (code & INCLUDED) === 0);

  constructor(
    name: string,
    frame: Frame,
    codes: Uint8Array,
    private readonly through: readonly number[] | undefined,
  ) {
    super(name, frame, codes);
    const { width, height, periodic } = frame;
    const count = width * height;
    this.neighbours = Int32Array.from({ length: count * 4 }, (_, i) => {
      const { x, y } = this.at(i >> 2);
      let [nx, ny] = [x + (DX[i & 3] as number), y + (DY[i & 3] as number)];
      if (periodic) [nx, ny] = [(nx + width) % width, (ny + height) % height];
      return nx < 0 || ny < 0 || nx >= width || ny >= height ? -1 : ny * width + nx;
    });
    this.order = new Int32Array(count);
    this.low = new Int32Array(count);
    this.parent = new Int32Array(count);
    this.via = new Int8Array(count);
    this.next = new Uint8Array(count);
    this.below = new Int32Array(count);
    this.forced = new Uint8Array(count);
  }

  protected check(cells: FrameCells): Broken | undefined {
    const { seen, through } = this;
    const needed = through ?? this.mustHave();
    const [root] = needed;
    if (root === undefined) return undefined;
    for (const place of needed) {
      if (!((seen[place] as number) & INCLUDED)) {
        return this.broken("a cell that has to be on the way cannot have it", [this.at(place)]);
      }
    }
    this.search(root, needed);
    const apart = needed.find((place) => this.order[place] === 0);
    if (apart !== undefined) {
      return this.broken("no way is left between two cells", [this.at(root), this.at(apart)]);
    }
    for (let place = 0; place < seen.length; place++) {
      const has = seen[place] as number;
      if (!(has & INCLUDED)) continue;
      const forced = this.forced[place] as number;
      if (forced === INCLUDED && !(has & OTHER)) continue;
      let keep: Uint8Array | undefined;
      if (forced) keep = this.openTiles(forced);
      else if (!through && this.order[place] === 0) keep = this.closed;
      if (!keep || cells.keep(place, keep)) continue;
      const message = forced
        ? "every way leads over a cell that cannot have it"
        : "a cell is cut off";
      return this.broken(message, [this.at(place)]);
    }
    return undefined;
  }

  private readonly open = new Map<number, Uint8Array>();

  private openTiles(forced: number): Uint8Array {
    let tiles = this.open.get(forced);
    if (!tiles) {
      tiles = this.tilesWith((code) => (code & forced) === forced);
      this.open.set(forced, tiles);
    }
    return tiles;
  }

  private mustHave(): number[] {
    const found: number[] = [];
    for (let place = 0; place < this.seen.length; place++) {
      if (((this.seen[place] as number) & (INCLUDED | OTHER)) === INCLUDED) found.push(place);
    }
    return found;
  }

  private search(root: number, needed: readonly number[]): void {
    const { seen, neighbours, order, low, parent, via, next, below, forced } = this;
    order.fill(0);
    next.fill(0);
    below.fill(0);
    forced.fill(0);
    for (const place of needed) {
      below[place] = 1;
      forced[place] = INCLUDED;
    }
    let time = 1;
    order[root] = low[root] = time;
    parent[root] = -1;
    via[root] = -1;
    let at = root;
    while (at >= 0) {
      const side = next[at] as number;
      if (side < 4) {
        next[at] = side + 1;
        const other = neighbours[at * 4 + side] as number;
        const back = (side + 2) & 3;
        if (other < 0 || !((seen[at] as number) & (1 << side))) continue;
        if (!((seen[other] as number) & (1 << back)) || via[at] === back) continue;
        if (order[other] !== 0) {
          low[at] = Math.min(low[at] as number, order[other] as number);
          continue;
        }
        order[other] = low[other] = ++time;
        parent[other] = at;
        via[other] = side;
        at = other;
        continue;
      }
      const from = parent[at] as number;
      if (from >= 0 && (below[at] as number) > 0) {
        if ((low[at] as number) >= (order[from] as number)) {
          forced[from] = (forced[from] as number) | INCLUDED;
        }
        if ((low[at] as number) > (order[from] as number)) {
          const way = via[at] as number;
          forced[from] = (forced[from] as number) | INCLUDED | (1 << way);
          forced[at] = (forced[at] as number) | INCLUDED | (1 << ((way + 2) & 3));
        }
      }
      if (from >= 0) {
        low[from] = Math.min(low[from] as number, low[at] as number);
        below[from] = (below[from] as number) + (below[at] as number);
      }
      at = from;
    }
  }
}

const tilesAbout = (constraint: WfcConstraint): readonly string[] => {
  if ("count" in constraint) return constraint.count;
  const { path } = constraint;
  return Array.isArray(path) ? (path as readonly string[]) : Object.keys(path);
};

export const constraintName = (constraint: WfcConstraint): string =>
  constraint.name ??
  `${"count" in constraint ? "count" : "path"} of ${listed(tilesAbout(constraint))}`;

/** Checks a constraint and gets it ready for one solve. */
export function createConstraint(
  constraint: WfcConstraint,
  names: readonly string[],
  frame: Frame,
): Constraint {
  const { width, height } = frame;
  const isCount = "count" in constraint;
  const about = tilesAbout(constraint);
  const name = constraintName(constraint);
  if (about.length === 0) throw new Error(`[procgen] constraint "${name}" has no tiles`);
  const codes = new Uint8Array(names.length).fill(OTHER);
  for (const tile of about) {
    const index = names.indexOf(tile);
    if (index < 0) throw new Error(`[procgen] constraint "${name}": there is no tile "${tile}"`);
    let open = ALL_SIDES;
    if (!isCount && !Array.isArray(constraint.path)) {
      const sides = (constraint.path as Readonly<Record<string, readonly WfcSide[]>>)[tile] ?? [];
      open = 0;
      for (const side of sides) {
        const bit = SIDES.indexOf(side);
        if (bit < 0) {
          throw new Error(
            `[procgen] constraint "${name}": "${side}" of "${tile}" is not one of ${SIDES.join(", ")}`,
          );
        }
        open |= 1 << bit;
      }
    }
    codes[index] = INCLUDED | (isCount ? 0 : open);
  }
  if (isCount) {
    // Both may be more than there are cells: the same rules are also for maps of other sizes.
    const { min = 0, max = 1e9 } = constraint;
    check(`constraint "${name}": min`, min, 0, 1e9);
    check(`constraint "${name}": max`, max, min, 1e9);
    return new CountConstraint(name, frame, codes, min, max);
  }
  const through = constraint.through?.map(({ x, y }) => {
    check(`constraint "${name}": x of a cell in \`through\``, x, 0, width - 1);
    check(`constraint "${name}": y of a cell in \`through\``, y, 0, height - 1);
    return y * width + x;
  });
  if (through && through.length < 2) {
    throw new Error(`[procgen] constraint "${name}": \`through\` needs two cells or more`);
  }
  return new PathConstraint(name, frame, codes, through);
}
