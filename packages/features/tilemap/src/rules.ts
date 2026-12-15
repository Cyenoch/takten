import type { Rect } from "@takten/math";

import { EMPTY, FLIP_X, FLIP_Y, parseCell, transformCell } from "./cell";
import { Changes, readPattern, type CellChange, type CellPosition, type CellReader } from "./edit";
import { CHUNK_CELLS, CHUNK_SIZE, chunkKeyOf, chunkX, chunkY, indexInChunk, isCell } from "./map";
import { cellRandom } from "./random";
import { fitsEntry, parseRuleEntry, type RuleEntry } from "./ruleEntry";
import type { RuleDef, RuleSetDef } from "./tilesetDef";
import type { TileSet } from "./tileset";

export interface RulePaint {
  /** Has the rules, and the tiles they put down. */
  readonly tileset: TileSet;
  /** Name in `TileSetDef.rules`. */
  readonly rules: string;
  /** The painted layer that the rules look at. */
  readonly from: CellReader & { readonly tileset: TileSet };
  readonly seed: number;
  /** Cells of the painted layer. Rules fit nowhere beyond, and see their `outside` there. Default: it has no end. */
  readonly bounds?: Rect;
  /**
   * Where several rules put a tile into a cell, the one behind all others has level 0. Every level needs a layer of its
   * own, the higher in front. Default 0.
   */
  readonly level?: number;
}

/** An entry of a pattern around its middle that is not ".". */
interface Check {
  readonly dx: number;
  readonly dy: number;
  /** By the number of a value: 1 where it fits. */
  readonly fits: Uint8Array;
}

interface Stamp {
  readonly dx: number;
  readonly dy: number;
  readonly cell: number;
}

interface Variant {
  readonly checks: readonly Check[];
  /** One of them is picked. */
  readonly stamps: readonly (readonly Stamp[])[];
}

interface Rule {
  /** Place in the set. */
  readonly index: number;
  /** As painted, and mirrored if the rule says so. */
  readonly variants: readonly Variant[];
  readonly def: RuleDef;
}

interface CompiledRules {
  /** Those that fit a cell as far as its own value goes, by the number of that value. Most rules fail there. */
  readonly rulesFor: readonly (readonly Rule[])[];
  /** Number of each value that a pattern names. Others are `numbers.size`, and beyond the bounds one more. */
  readonly numbers: ReadonlyMap<number, number>;
  /** How far patterns look, and how far from where it fits a rule puts tiles. */
  readonly sight: number;
  readonly throwing: number;
}

const compiled = new WeakMap<RuleSetDef, CompiledRules>();

function compile(set: RuleSetDef): CompiledRules {
  const known = compiled.get(set);
  if (known) return known;
  const patterns = set.rules.map((r) =>
    r.pattern.map((row) => row.split(" ").filter(Boolean).map(parseRuleEntry)),
  );
  const named = patterns.flat(2).flatMap((e) => (Array.isArray(e.values) ? e.values : []));
  const numbers = new Map([0, ...named].map((value) => [value, 0]));
  [...numbers.keys()].forEach((value, i) => numbers.set(value, i));
  let sight = 0;
  let throwing = 0;
  const rulesFor: Rule[][] = Array.from({ length: numbers.size + 1 }, () => []);
  set.rules.forEach((def, index) => {
    const pattern = patterns[index] as RuleEntry[][];
    const middle = pattern.length >> 1;
    sight = Math.max(sight, middle);
    const fitsOf = (entry: RuleEntry): Uint8Array =>
      Uint8Array.from([
        ...[...numbers.keys()].map((value) => Number(fitsEntry(entry, value))),
        // Any other value is none of those named.
        Number(entry.values === "any" ? !entry.not : entry.not),
        Number(def.outside !== undefined && fitsEntry(entry, def.outside)),
      ]);
    const checks = pattern
      .flatMap((row, y) =>
        row.map((entry, x) => ({ dx: x - middle, dy: y - middle, entry, fits: fitsOf(entry) })),
      )
      .filter(({ dx, dy, entry }) => entry.values !== undefined && (dx !== 0 || dy !== 0))
      // What is close decides most often.
      .sort((a, b) => a.dx * a.dx + a.dy * a.dy - b.dx * b.dx - b.dy * b.dy);
    const stamps = def.tiles.map((tiles): Stamp[] => {
      if (typeof tiles === "string") return [{ dx: 0, dy: 0, cell: parseCell(tiles) }];
      const { width, cells } = readPattern(tiles);
      const [left, top] = tiles.at ?? [0, 0];
      return Array.from(cells, (cell, n) => ({
        dx: left + (n % width),
        dy: top + Math.floor(n / width),
        cell,
      })).filter(({ cell }) => cell !== EMPTY);
    });
    for (const { dx, dy } of stamps.flat()) {
      throwing = Math.max(throwing, Math.abs(dx), Math.abs(dy));
    }
    const flips = [
      0,
      ...(def.flipX ? [FLIP_X] : []),
      ...(def.flipY ? [FLIP_Y] : []),
      ...(def.flipX && def.flipY ? [FLIP_X | FLIP_Y] : []),
    ];
    const variants = flips.map((flip): Variant => {
      const x = (dx: number) => (flip & FLIP_X && dx !== 0 ? -dx : dx);
      const y = (dy: number) => (flip & FLIP_Y && dy !== 0 ? -dy : dy);
      return {
        checks: checks.map((c) => ({ dx: x(c.dx), dy: y(c.dy), fits: c.fits })),
        stamps: stamps.map((stamp) =>
          stamp.map((s) => ({ dx: x(s.dx), dy: y(s.dy), cell: transformCell(s.cell, flip) })),
        ),
      };
    });
    const own = pattern[middle]?.[middle] as RuleEntry;
    const fits = own.values === undefined ? undefined : fitsOf(own);
    rulesFor.forEach((rules, n) => {
      if (fits?.[n] !== 0) rules.push({ index, variants, def });
    });
  });
  const result = { rulesFor, numbers, sight, throwing };
  compiled.set(set, result);
  return result;
}

/** A remainder that is never negative. */
const remainder = (a: number, b: number): number => ((a % b) + b) % b;

function isPlace({ modulo, offset, checker }: RuleDef, x: number, y: number): boolean {
  if (!modulo) return true;
  const [columns, rows] = modulo;
  const [left, top] = offset ?? [0, 0];
  const shiftX = checker === "horizontal" ? -remainder(Math.floor(y / rows), 2) : left;
  const shiftY = checker === "vertical" ? -remainder(Math.floor(x / columns), 2) : top;
  return remainder(x - shiftX, columns) === 0 && remainder(y - shiftY, rows) === 0;
}

/** The cells of one chunk that have to be decided again. */
interface Marks {
  readonly cells: Uint8Array;
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

function markAround(positions: Iterable<CellPosition>, reach: number): Map<number, Marks> {
  const chunks = new Map<number, Marks>();
  for (const { x: px, y: py } of positions) {
    for (let y = py - reach; y <= py + reach; y++) {
      for (let x = px - reach; x <= px + reach; x++) {
        if (!isCell(x, y)) continue;
        const key = chunkKeyOf(x, y);
        let m = chunks.get(key);
        if (!m) {
          m = { cells: new Uint8Array(CHUNK_CELLS), minX: x, minY: y, maxX: x, maxY: y };
          chunks.set(key, m);
        }
        m.cells[indexInChunk(x, y)] = 1;
        if (x < m.minX) m.minX = x;
        if (y < m.minY) m.minY = y;
        if (x > m.maxX) m.maxX = x;
        if (y > m.maxY) m.maxY = y;
      }
    }
  }
  return chunks;
}

/**
 * Makes a layer look like what is painted on another one. `painted` are the cells of that other layer that changed, or
 * all of them for a whole layer: the result is the same. Cells where no rule puts a tile become empty.
 */
export function applyRules(
  cells: CellReader,
  painted: Iterable<CellPosition>,
  { tileset, rules: name, from, seed, bounds, level = 0 }: RulePaint,
): CellChange[] {
  const set = tileset.def.rules?.[name];
  if (!set) {
    const known = Object.keys(tileset.def.rules ?? {}).join(", ") || "none";
    throw new Error(`[tilemap] the tile set has no rules "${name}"; it has ${known}`);
  }
  if (typeof from.tileset.def.data?.[set.value] !== "number") {
    throw new Error(
      `[tilemap] rules "${name}" need the number "${set.value}" in the data of the painted tiles`,
    );
  }
  const { rulesFor, numbers, sight, throwing } = compile(set);
  const other = numbers.size;
  const beyond = other + 1;

  const numberOfCell = new Map<number, number>([[EMPTY, 0]]);
  const numberAt = (x: number, y: number): number => {
    if (
      bounds &&
      (x < bounds.x ||
        y < bounds.y ||
        x >= bounds.x + bounds.width ||
        y >= bounds.y + bounds.height)
    ) {
      return beyond;
    }
    const cell = from.get(x, y);
    let n = numberOfCell.get(cell);
    if (n === undefined) {
      n = numbers.get(from.tileset.tile(cell).data[set.value] as number) ?? other;
      numberOfCell.set(cell, n);
    }
    return n;
  };

  const changes = new Changes(cells);
  for (const [key, marks] of markAround(painted, sight + throwing)) {
    // Every place from where a rule may reach a marked cell, and what it sees from there.
    const left = marks.minX - throwing;
    const top = marks.minY - throwing;
    const right = marks.maxX + throwing;
    const bottom = marks.maxY + throwing;
    const columns = right - left + 1 + 2 * sight;
    const seen = new Uint16Array(columns * (bottom - top + 1 + 2 * sight));
    for (let y = top - sight, i = 0; y <= bottom + sight; y++) {
      for (let x = left - sight; x <= right + sight; x++) seen[i++] = numberAt(x, y);
    }
    const [originX, originY] = [chunkX(key) * CHUNK_SIZE, chunkY(key) * CHUNK_SIZE];
    /** What each cell gets, from front to back: rule and cell in turn. */
    const tiles: (number[] | undefined)[] = [];

    const put = (rule: number, { stamps }: Variant, variant: number, x: number, y: number) => {
      const salt = Math.imul(rule * 4 + variant + 1, 0x9e3779b1);
      const pick =
        stamps.length === 1 ? 0 : Math.floor(cellRandom(seed ^ salt, x, y) * stamps.length);
      for (const { dx, dy, cell } of stamps[pick] as readonly Stamp[]) {
        const [cx, cy] = [x + dx - originX, y + dy - originY];
        if (cx < 0 || cy < 0 || cx >= CHUNK_SIZE || cy >= CHUNK_SIZE) continue;
        (tiles[cy * CHUNK_SIZE + cx] ??= []).push(rule, cell);
      }
    };
    const place = (x: number, y: number): void => {
      const middle = (y - top + sight) * columns + x - left + sight;
      const own = seen[middle] as number;
      if (own === beyond) return;
      for (const { index, variants, def } of rulesFor[own] as readonly Rule[]) {
        const { chance = 1, breakOnMatch = true } = def;
        for (let v = 0; v < variants.length; v++) {
          const variant = variants[v] as Variant;
          if (!fitsAt(variant.checks, seen, middle, columns)) continue;
          if (!isPlace(def, x, y)) break;
          if (chance < 1 && cellRandom(seed + index, x, y) >= chance) break;
          put(index, variant, v, x, y);
          if (breakOnMatch) return;
        }
      }
    };
    for (let y = top; y <= bottom; y++) for (let x = left; x <= right; x++) place(x, y);

    marks.cells.forEach((marked, i) => {
      if (marked === 0) return;
      const x = originX + (i & 31);
      changes.set(x, originY + (i >> 5), tileAtLevel(tiles[i], level));
    });
  }
  return changes.done();
}

function fitsAt(
  checks: readonly Check[],
  seen: Uint16Array,
  middle: number,
  columns: number,
): boolean {
  for (const { dx, dy, fits } of checks) {
    if (fits[seen[middle + dy * columns + dx] as number] === 0) return false;
  }
  return true;
}

/** `tiles` are rule and cell in turn, in the order of the places they come from. */
function tileAtLevel(tiles: readonly number[] | undefined, level: number): number {
  if (!tiles) return EMPTY;
  if (tiles.length === 2) return level === 0 ? (tiles[1] as number) : EMPTY;
  const order = Array.from({ length: tiles.length / 2 }, (_, i) => i);
  // The last rule is at the back. Within a rule, a place further down covers those before it.
  order.sort((a, b) => (tiles[2 * b] as number) - (tiles[2 * a] as number) || a - b);
  const at = order[level];
  return at === undefined ? EMPTY : (tiles[2 * at + 1] as number);
}
