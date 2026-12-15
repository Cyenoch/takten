import { createRng, detLog, type Vec2 } from "@takten/math";

import type { Grid } from "./grid";
import { check, failure, type Failure } from "./result";
import { attemptRandom, type Random } from "./seed";
import type { Steps } from "./steps";
import {
  createConstraint,
  placesText,
  type Broken,
  type Constraint,
  type Frame,
  type FrameCells,
  type WfcConstraint,
} from "./wfcConstraints";
import {
  ALLOWED,
  CELL_SLICE,
  CHOSEN,
  CONSTRAINT,
  EDGE,
  TRIED,
  type Removals,
  createDomainsSteps,
  spaceOf,
  usesBits,
  type CellWeights,
  type Domains,
  type Space,
} from "./wfcDomains";
import { DX, DY, pairsOf, type Model } from "./wfcModel";

/**
 * Which cell is decided next. `entropy`: the one with the least choice left, as Gumin's original. `scanline`: row by row,
 * as Merrell's model synthesis. `growing`: the least choice among cells next to decided ones, so the result grows from
 * one place.
 */
export type WfcOrder = "entropy" | "scanline" | "growing";

/** `impossible`: no grid follows the rules, whatever the seed. `limit`: none was found within the limits. */
export interface WfcFailure extends Failure<"impossible" | "limit"> {
  /** Where the last contradiction was. */
  readonly cells: readonly Readonly<Vec2>[];
  /** The constraint that it broke; undefined for the rules, `allow` and `edges`. */
  readonly constraint?: string;
}

const SIDES = ["right of", "below", "left of", "above"];
/** Support counts kept at once: two bytes each at most. */
const MAX_COUNTS = 2 ** 25;
/** Contradictions without getting further until the search goes back several choices at once, and how many at first. */
const PATIENCE = 24;
const JUMP = 8;

/** The smallest of many numbers that change one at a time (a tournament tree). Equal ones: the first. */
class Smallest {
  private readonly size: number;
  private readonly values: Float64Array;

  constructor(count: number) {
    let size = 1;
    while (size < count) size *= 2;
    this.size = size;
    this.values = new Float64Array(2 * size).fill(Infinity);
  }

  set(index: number, value: number): void {
    const { values } = this;
    let i = this.size + index;
    values[i] = value;
    for (i >>= 1; i > 0; i >>= 1) {
      const smaller = Math.min(values[2 * i] as number, values[2 * i + 1] as number);
      if (values[i] === smaller) return;
      values[i] = smaller;
    }
  }

  /** -1 if all are infinite. */
  index(): number {
    const { values, size } = this;
    if (values[1] === Infinity) return -1;
    let i = 1;
    while (i < size) i = values[2 * i] === values[i] ? 2 * i : 2 * i + 1;
    return i - size;
  }
}

/** One solve of the solver, in the names of the model. */
export interface Problem {
  readonly model: Model;
  readonly seed: number;
  /** Cells of the output. */
  readonly width: number;
  readonly height: number;
  readonly periodic: boolean;
  readonly allow?: ((x: number, y: number) => readonly string[] | undefined) | undefined;
  /** As `allow`, from the edges of the map. */
  readonly edges?: ((x: number, y: number) => readonly string[] | undefined) | undefined;
  /** Cells that get what `allow` says only as far as the rules and those before them let them. */
  readonly optional?: readonly Vec2[];
  readonly weightAt?: ((tile: string, x: number, y: number) => number) | undefined;
  readonly cohesion?: Readonly<Partial<Record<string, number>>> | undefined;
  readonly accept?: ((grid: Grid) => boolean) | undefined;
  readonly order: WfcOrder;
  readonly maxBacktracks: number;
  readonly attempts: number;
  /** For messages: what is solved, e.g. "20x14", and where a cell is. */
  readonly what: string;
  readonly where: (x: number, y: number) => Vec2;
  readonly constraints: readonly WfcConstraint[];
  /** The map that the constraints are about; `where` gives places in it. */
  readonly frame: Frame;
  readonly watch?: Watch;
}

/** For `explainWfc`. */
export interface Watch {
  readonly log: Removals;
  /** Called with each contradiction before it is taken back. `cell` has nothing left, if that is what it was. */
  contradicted(contradiction: Contradiction, cell: number | undefined): void;
}

/** The first thing that could not be, in words and as cells. */
export type Contradiction = Omit<Broken, "constraint"> & { readonly constraint?: string };

/** The constraints of a solve, and which cell of the wave decides each cell of their map. */
class Constraints implements FrameCells {
  private readonly all: readonly Constraint[];
  /** Cell of the wave by place, or -1 where nothing is solved, and where in its patterns the place is. */
  private readonly cellOf: Int32Array;
  private readonly offsetOf: Uint8Array;
  /** The places that a cell decides are `places[starts[cell] ..]`. */
  private readonly starts: Int32Array;
  private readonly places: Int32Array;
  private domains: Domains | undefined;

  constructor(
    private readonly space: Space,
    private readonly problem: Problem,
    /** Cells of the output whose tile is that of the map, whatever the solver makes there. */
    left: ReadonlySet<number>,
  ) {
    const { frame, width, height, constraints, where } = problem;
    const { names, size } = space.model;
    this.all = constraints.map((constraint) => createConstraint(constraint, names, frame));
    this.cellOf = new Int32Array(frame.width * frame.height).fill(-1);
    this.offsetOf = new Uint8Array(this.cellOf.length);
    this.starts = new Int32Array(space.cells + 1);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const [cx, cy] = [Math.min(x, space.width - 1), Math.min(y, space.height - 1)];
        const at = where(x, y);
        if (left.has(y * width + x) || frame.isIgnored?.(at.x, at.y)) continue;
        const place = at.y * frame.width + at.x;
        const cell = cy * space.width + cx;
        this.cellOf[place] = cell;
        this.offsetOf[place] = (y - cy) * size + x - cx;
        this.starts[cell + 1] = (this.starts[cell + 1] as number) + 1;
      }
    }
    for (let cell = 0; cell < space.cells; cell++) {
      this.starts[cell + 1] = (this.starts[cell + 1] as number) + (this.starts[cell] as number);
    }
    const used = this.starts.slice();
    this.places = new Int32Array(width * height);
    this.cellOf.forEach((cell, place) => {
      if (cell < 0) return;
      const at = used[cell] as number;
      this.places[at] = place;
      used[cell] = at + 1;
    });
  }

  /** Looks at all cells of other domains. */
  attach(domains: Domains): void {
    this.domains = domains;
    for (let cell = 0; cell < this.space.cells; cell++) this.update(cell);
  }

  update(cell: number): void {
    for (let i = this.starts[cell] as number; i < (this.starts[cell + 1] as number); i++) {
      for (const constraint of this.all) constraint.update(this.places[i] as number, this);
    }
  }

  narrow(): Broken | undefined {
    for (const [i, constraint] of this.all.entries()) {
      (this.domains as Domains).cause = CONSTRAINT - i;
      const broken = constraint.narrow(this);
      if (broken) return broken;
    }
    return undefined;
  }

  tiles(place: number, visit: (tile: number) => boolean): void {
    const { count, size, values } = this.space.model;
    const cell = this.cellOf[place] as number;
    const offset = this.offsetOf[place] as number;
    const domains = this.domains as Domains;
    for (let p = 0; p < count; p++) {
      if (domains.has(cell, p) && !visit(values[p * size * size + offset] as number)) return;
    }
  }

  keep(place: number, keep: Uint8Array): boolean {
    const { count, size, values } = this.space.model;
    const cell = this.cellOf[place] as number;
    if (cell < 0) return keep[this.problem.frame.grid?.cells[place] as number] !== 0;
    const offset = this.offsetOf[place] as number;
    const domains = this.domains as Domains;
    for (let p = 0; p < count; p++) {
      if (!domains.has(cell, p) || keep[values[p * size * size + offset] as number]) continue;
      if (!domains.remove(cell, p)) return false;
    }
    return true;
  }
}

/** Follows the last changes to their end: the rules first, then the constraints, until neither removes anything. */
function* settleSteps(
  domains: Domains,
  constraints: Constraints | undefined,
  changed: (cell: number) => void,
  ruled: () => Contradiction,
): Steps<Contradiction | undefined> {
  for (;;) {
    for (let state = domains.propagate(); state !== "done"; state = domains.propagate()) {
      yield;
      if (state === "conflict") return ruled();
    }
    if (!constraints) return undefined;
    for (const cell of domains.changed.take()) {
      changed(cell);
      constraints.update(cell);
    }
    const { mark } = domains;
    const broken = constraints.narrow();
    if (broken) return broken;
    if (domains.mark === mark) return undefined;
    yield;
  }
}

export function* solveSteps(
  problem: Problem,
): Steps<{ readonly ok: true; readonly grid: Grid } | WfcFailure> {
  const { model, seed, width, height, periodic, accept, attempts, what, where } = problem;
  const { size, count, names, values } = model;
  const area = size * size;
  if (width < size || height < size) {
    throw new RangeError(`[procgen] ${what} is smaller than the patterns of ${size}x${size}`);
  }
  // Without repeating, the last pattern of a row also gives the cells after it.
  const space = periodic
    ? spaceOf(model, width, height, true)
    : spaceOf(model, width - size + 1, height - size + 1, false);
  const { cells } = space;
  if (!usesBits(model) && cells * count * 4 > MAX_COUNTS) {
    throw new RangeError(
      `[procgen] ${what} with ${count} patterns needs ${cells * count * 4} counts, more than ${MAX_COUNTS}; make it in regions, or use fewer patterns (smaller ones, without turns)`,
    );
  }
  const placeOf = (cell: number) => where(cell % space.width, Math.floor(cell / space.width));
  const at = (cell: number) => placesText([placeOf(cell)]);
  const fail = (
    reason: WfcFailure["reason"],
    message: string,
    last?: Contradiction,
  ): WfcFailure => ({
    ...failure(reason, seed, `waveFunctionCollapse: ${message}`),
    cells: last?.cells ?? [],
    ...(last?.constraint !== undefined && { constraint: last.constraint }),
  });
  /** A contradiction between the rules and what is left at two cells. */
  const ruledOut = (domains: Domains): Contradiction => {
    const { cell, side, from } = domains.conflict;
    return {
      message: `no tile fits at ${at(cell)}: what may be ${SIDES[side]} ${tilesAt(domains, from)} at ${at(from)} is excluded by the other rules, \`allow\` or \`edges\``,
      cells: [placeOf(cell), placeOf(from)],
    };
  };
  const inWords = ({ constraint, message, cells: places }: Contradiction) =>
    constraint === undefined
      ? message
      : `constraint "${constraint}": ${message}${places.length > 0 ? `: ${placesText(places)}` : ""}`;
  const tilesAt = (domains: Domains, cell: number) => {
    const present = new Set<number>();
    for (let p = 0; p < count; p++)
      if (domains.has(cell, p)) present.add(values[p * area] as number);
    const all = [...present].sort((a, b) => a - b).map((tile) => `"${names[tile]}"`);
    return all.length > 6
      ? `${all.slice(0, 6).join(", ")} and ${all.length - 6} more`
      : all.join(", ");
  };

  const indexOf = (name: string): number => {
    const tile = names.indexOf(name);
    if (tile < 0) throw new Error(`[procgen] there is no tile "${name}"`);
    return tile;
  };
  let cohesion: Float64Array | undefined;
  if (problem.cohesion) {
    for (const [name, value] of Object.entries(problem.cohesion)) {
      if (value === undefined) continue;
      const tile = indexOf(name);
      check(`the cohesion of tile "${name}"`, value, 1e-9, 1e9, false);
      if (value === 1) continue;
      cohesion ??= new Float64Array(names.length).fill(1);
      cohesion[tile] = value;
    }
  }

  // What follows from `allow`, `edges` and the rules alone is the same for every attempt.
  const factors = problem.weightAt && new Float64Array(cells * names.length).fill(Number.NaN);
  const weightIn =
    factors &&
    ((p: number, cell: number) => {
      const tile = values[p * area] as number;
      const index = cell * names.length + tile;
      let factor = factors[index] as number;
      if (Number.isNaN(factor)) {
        const [x, y] = [cell % space.width, Math.floor(cell / space.width)];
        factor = (problem.weightAt as NonNullable<Problem["weightAt"]>)(
          names[tile] as string,
          x,
          y,
        );
        check(`weightAt("${names[tile]}") at ${at(cell)}`, factor, 1e-9, 1e9, false);
        factors[index] = factor;
      }
      return (model.weights[p] as number) * factor;
    });
  const cellWeights: CellWeights = weightIn
    ? {
        weight: weightIn,
        weightLog: (p, cell) => {
          const weight = weightIn(p, cell);
          return weight * detLog(weight);
        },
      }
    : { weight: (p) => model.weights[p] as number, weightLog: (p) => model.logs[p] as number };
  yield;
  const start = yield* createDomainsSteps(space, cellWeights);
  const { watch } = problem;
  start.log = watch?.log;
  start.cause = EDGE;
  // A pattern that allows nothing on a side cannot be where there is a cell on that side.
  for (let side = 0; side < 4; side++) {
    const starts = model.starts[side] as Int32Array;
    for (let p = 0; p < count; p++) {
      if (starts[p + 1] !== starts[p]) continue;
      for (let cell = 0; cell < cells; cell++) {
        if ((space.neighbours[cell * 4 + side] as number) >= 0) start.remove(cell, p);
      }
    }
  }
  const allowed = new Uint8Array(names.length);
  const causeOf = (x: number, y: number, limit: number) =>
    ALLOWED - ((limit * height + y) * width + x);
  /** Removes every pattern that has a tile at the cell which is not in `allowed`. False when a cell has nothing left. */
  const limitTo = (x: number, y: number, cause: number): boolean => {
    start.cause = cause;
    let isLeft = true;
    for (let oy = 0; oy < size; oy++) {
      for (let ox = 0; ox < size; ox++) {
        let [cx, cy] = [x - ox, y - oy];
        if (periodic) [cx, cy] = [(cx + width) % width, (cy + height) % height];
        else if (cx < 0 || cy < 0 || cx >= space.width || cy >= space.height) continue;
        const cell = cy * space.width + cx;
        for (let p = 0; p < count; p++) {
          if (allowed[values[p * area + oy * size + ox] as number]) continue;
          if (!start.remove(cell, p)) isLeft = false;
        }
      }
    }
    return isLeft;
  };
  const limitToSome = (some: readonly string[], x: number, y: number, limit: number): boolean => {
    // With `onlyAtEdges`, whether there is none depends on how large the map is.
    if (some.length === 0 && limit === 0)
      throw new Error(`[procgen] \`allow\` gives no tile for ${placesText([where(x, y)])}`);
    allowed.fill(0);
    for (const name of some) allowed[indexOf(name)] = 1;
    return limitTo(x, y, causeOf(x, y, limit));
  };
  const { optional = [] } = problem;
  const isOptional = new Set(optional.map(({ x, y }) => y * width + x));
  for (const [limit, allow] of [problem.allow, problem.edges].entries()) {
    if (!allow) continue;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const some = limit === 0 && isOptional.has(y * width + x) ? undefined : allow(x, y);
        if (some) limitToSome(some, x, y, limit);
      }
      if (y % 16 === 15) yield;
    }
  }
  /** Those of `optional` that contradict the others. */
  const left = new Set<number>();
  if (optional.length > 0 && !start.sizes.includes(0)) {
    const follows = function* (): Steps<boolean> {
      for (;;) {
        const state = start.propagate();
        if (state !== "more") return state === "done";
        yield;
      }
    };
    // A contradiction without them leaves a cell empty, which fails below.
    if (yield* follows()) {
      for (const { x, y } of optional) {
        const some = problem.allow?.(x, y);
        if (!some) continue;
        const { mark } = start;
        if (limitToSome(some, x, y, 0) && (yield* follows())) continue;
        start.undo(mark);
        left.add(y * width + x);
        // As a whole it does not fit the patterns, but the tile beside it can still be one that may touch it.
        const tiles = some.map(indexOf);
        for (let side = 0; side < 4; side++) {
          const [nx, ny] = [x + (DX[side] as number), y + (DY[side] as number)];
          if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
          const there = where(nx, ny);
          if (isOptional.has(ny * width + nx) || problem.frame.isIgnored?.(there.x, there.y)) {
            continue;
          }
          const fits = pairsOf(model);
          const n = names.length;
          for (let b = 0; b < n; b++) {
            allowed[b] = tiles.some((a) => fits[(side * n + a) * n + b]) ? 1 : 0;
          }
          const before = start.mark;
          if (limitTo(nx, ny, causeOf(x, y, 0)) && (yield* follows())) continue;
          start.undo(before);
        }
      }
    }
  }
  const empty = start.sizes.indexOf(0);
  if (empty >= 0) {
    const nothing: Contradiction = {
      message: `no tile fits at ${at(empty)} in ${what}: \`allow\`, \`edges\` and the rules leave nothing there`,
      cells: [placeOf(empty)],
    };
    watch?.contradicted(nothing, empty);
    return fail("impossible", nothing.message, nothing);
  }
  const constraints =
    problem.constraints.length > 0 ? new Constraints(space, problem, left) : undefined;
  const ignored =
    cohesion && (left.size > 0 || problem.frame.isIgnored)
      ? Uint8Array.from({ length: cells }, (_, cell) => {
          const [x, y] = [cell % space.width, Math.floor(cell / space.width)];
          const place = where(x, y);
          return Number(
            left.has(y * width + x) || Boolean(problem.frame.isIgnored?.(place.x, place.y)),
          );
        })
      : undefined;
  constraints?.attach(start);
  const never = yield* settleSteps(
    start,
    constraints,
    () => {},
    () => ruledOut(start),
  );
  if (never) {
    watch?.contradicted(never, never.constraint === undefined ? start.conflict.cell : undefined);
    return fail("impossible", `${what} cannot be filled: ${inWords(never)}`, never);
  }
  const known = watch?.log.length ?? 0;

  let rejected = 0;
  let last: Contradiction | undefined;
  /** How many contradictions each constraint was, over all attempts, and all together. */
  const broken = new Map<string, number>();
  let contradictions = 0;
  for (let attempt = 0; attempt < attempts; attempt++) {
    const domains = yield* start.copySteps();
    watch?.log.shorten(known);
    constraints?.attach(domains);
    const random = attemptRandom(seed, attempt);
    const found = yield* searchSteps(
      space,
      domains,
      random,
      problem,
      weightIn,
      cohesion,
      ignored,
      constraints,
      (contradiction) => {
        contradictions++;
        watch?.contradicted(
          contradiction ?? ruledOut(domains),
          contradiction ? undefined : domains.conflict.cell,
        );
        last = contradiction ?? { message: "", cells: [placeOf(domains.conflict.cell)] };
        const { constraint } = last;
        if (constraint !== undefined) broken.set(constraint, (broken.get(constraint) ?? 0) + 1);
      },
    );
    if (found === "impossible") {
      return fail(
        "impossible",
        `every way to fill ${what} was tried; the last one failed at ${placesText(last?.cells ?? [])}${blame(broken, contradictions)}`,
        last,
      );
    }
    if (found === "limit") continue;
    const grid: Grid = { width, height, cells: new Uint8Array(width * height) };
    const chosen = new Int32Array(cells);
    for (let cell = 0; cell < cells; cell++) {
      let p = 0;
      while (!domains.has(cell, p)) p++;
      chosen[cell] = p;
      if (cell % CELL_SLICE === CELL_SLICE - 1) yield;
    }
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const [cx, cy] = [Math.min(x, space.width - 1), Math.min(y, space.height - 1)];
        const p = chosen[cy * space.width + cx] as number;
        grid.cells[y * width + x] = values[p * area + (y - cy) * size + x - cx] as number;
      }
    }
    if (!accept || accept(grid)) return { ok: true, grid };
    rejected++;
  }
  const place = last ? `, the last one at ${placesText(last.cells)}` : "";
  return fail(
    "limit",
    `nothing for ${what} in ${attempts} attempts: \`accept\` rejected ${rejected}, ${attempts - rejected} took back more than ${problem.maxBacktracks} choices${place}${blame(broken, contradictions)}`,
    last,
  );
}

/** Which constraints were in the way how often. */
const blame = (broken: ReadonlyMap<string, number>, contradictions: number): string =>
  [...broken]
    .sort(([a, n], [b, m]) => m - n || (a < b ? -1 : 1))
    .map(([name, n]) => `; constraint "${name}" was broken ${n} of ${contradictions} times`)
    .join("");

/** Stands for a contradiction of the rules, whose words would cost more than the search. */
const RULES: Contradiction = { message: "", cells: [] };

function* searchSteps(
  space: Space,
  domains: Domains,
  random: Random,
  { model, order, maxBacktracks }: Problem,
  weightIn: ((p: number, cell: number) => number) | undefined,
  cohesion: Float64Array | undefined,
  ignored: Uint8Array | undefined,
  constraints: Constraints | undefined,
  /** Told of every contradiction; undefined for one of the rules. */
  contradicted: (contradiction: Contradiction | undefined) => void,
): Steps<"done" | "impossible" | "limit"> {
  const { weights, logs, count, size, values } = model;
  const area = size * size;
  const { cells, neighbours } = space;
  const { sizes } = domains;
  const choices: { readonly cell: number; readonly tile: number; readonly mark: number }[] = [];
  // Ties are broken at random but the same way throughout, or the grid would grow from its corner.
  const ties = createRng(Math.floor(random() * 0x100000000));
  const bias = Float64Array.from({ length: cells }, () => ties() * 1e-6);
  const entropy = new Float64Array(cells);
  const next = new Smallest(cells);
  const touchesDecided = (cell: number) => {
    for (let side = 0; side < 4; side++) {
      const other = neighbours[cell * 4 + side] as number;
      if (other >= 0 && sizes[other] === 1) return true;
    }
    return false;
  };
  const rank = (cell: number) => {
    if (order === "scanline") next.set(cell, (sizes[cell] as number) < 2 ? Infinity : cell);
    else if (order === "entropy") next.set(cell, entropy[cell] as number);
    else {
      const own = entropy[cell] as number;
      next.set(cell, own === Infinity || touchesDecided(cell) ? own : own + 1000);
    }
  };
  const update = (cell: number) => {
    if (order !== "scanline" && (sizes[cell] as number) < 2) entropy[cell] = Infinity;
    else if (order !== "scanline") {
      let sum = 0;
      let logSum = 0;
      if (domains.sums) {
        sum = domains.sums.weight[cell] as number;
        logSum = domains.sums.log[cell] as number;
      } else {
        for (let p = 0; p < count; p++) {
          if (!domains.has(cell, p)) continue;
          const weight = weightIn ? weightIn(p, cell) : (weights[p] as number);
          sum += weight;
          logSum += weightIn ? weight * detLog(weight) : (logs[p] as number);
        }
      }
      entropy[cell] =
        (sizes[cell] as number) < 2
          ? Infinity
          : detLog(sum) - logSum / sum + (bias[cell] as number);
    }
    rank(cell);
    if (order !== "growing") return;
    for (let side = 0; side < 4; side++) {
      const other = neighbours[cell * 4 + side] as number;
      if (other >= 0) rank(other);
    }
  };
  const updateChanged = () => {
    for (const cell of domains.changed.take()) update(cell);
  };
  const decidedTile = (other: number): number => {
    if (other < 0 || ignored?.[other]) return -1;
    if (size === 1) {
      if (sizes[other] !== 1) return -1;
      for (let p = 0; p < count; p++) if (domains.has(other, p)) return p;
      return -1;
    }
    let decided = -1;
    for (let p = 0; p < count; p++) {
      if (!domains.has(other, p)) continue;
      const tile = values[p * area] as number;
      if (decided < 0) decided = tile;
      else if (decided !== tile) return -1;
    }
    return decided;
  };
  const choose = (cell: number): number => {
    const n0 = cohesion ? decidedTile(neighbours[cell * 4] as number) : -1;
    const n1 = cohesion ? decidedTile(neighbours[cell * 4 + 1] as number) : -1;
    const n2 = cohesion ? decidedTile(neighbours[cell * 4 + 2] as number) : -1;
    const n3 = cohesion ? decidedTile(neighbours[cell * 4 + 3] as number) : -1;
    const weightOf = (p: number): number => {
      const base = weightIn ? weightIn(p, cell) : (weights[p] as number);
      if (!cohesion) return base;
      const tile = values[p * area] as number;
      const coh = cohesion[tile] as number;
      // Step-by-step multiplication avoids 1-ULP exponentiation drift across JS engines.
      let pull = 1;
      if (n0 === tile) pull *= coh;
      if (n1 === tile) pull *= coh;
      if (n2 === tile) pull *= coh;
      if (n3 === tile) pull *= coh;
      return base * pull;
    };
    let total = 0;
    for (let p = 0; p < count; p++) {
      if (domains.has(cell, p)) total += weightOf(p);
    }
    let roll = random() * total;
    let last = 0;
    for (let p = 0; p < count; p++) {
      if (!domains.has(cell, p)) continue;
      last = p;
      roll -= weightOf(p);
      if (roll < 0) break;
    }
    return last;
  };
  for (let cell = 0; cell < cells; cell++) {
    update(cell);
    if (cell % 512 === 511) yield;
  }
  domains.changed.take();

  let backtracks = 0;
  let work = 0;
  // The last choice is often not what led into a dead end. Where the search is stuck, it goes back further and further and
  // tries other ways from there. Only a choice under which everything failed is ruled out, so that is still a proof, and
  // because the patience grows, a small map is searched to its end.
  let deepest = 0;
  let stuck = 0;
  let patience = PATIENCE;
  let jump = JUMP;
  for (;;) {
    updateChanged();
    const cell = next.index();
    if (cell < 0) return "done";
    const tile = choose(cell);
    choices.push({ cell, tile, mark: domains.mark });
    domains.cause = CHOSEN;
    domains.keepOnly(cell, tile);
    for (;;) {
      const contradiction = yield* settleSteps(domains, constraints, update, () => RULES);
      if (!contradiction) break;
      contradicted(contradiction === RULES ? undefined : contradiction);
      const last = choices.pop();
      // Every choice was tried both ways.
      if (!last) return "impossible";
      if (++backtracks > maxBacktracks) return "limit";
      domains.undo(last.mark);
      domains.cause = TRIED;
      if (!domains.remove(last.cell, last.tile)) {
        throw new Error("[procgen] a choice without another tile");
      }
      if (++stuck < patience) continue;
      stuck = 0;
      patience += PATIENCE;
      const back = choices[Math.max(0, choices.length - jump)];
      if (!back) continue;
      choices.length = Math.max(0, choices.length - jump);
      domains.undo(back.mark);
      jump *= 2;
    }
    if (choices.length > deepest) {
      deepest = choices.length;
      stuck = 0;
      patience = PATIENCE;
      jump = JUMP;
    }
    if (++work % 16 === 0) yield;
  }
}
