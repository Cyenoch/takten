import type { Vec2 } from "@takten/math";

import { check } from "./result";
import { finish, type Steps } from "./steps";
import { mapTask, regionTask, type WfcOptions, type WfcRegionOptions, type WfcSide } from "./wfc";
import { constraintName, type BrokenCount } from "./wfcConstraints";
import { ALLOWED, CHOSEN, CONSTRAINT, EDGE, Removals, TRIED } from "./wfcDomains";
import { DX, DY, pairsOf } from "./wfcModel";
import { solveSteps, type Contradiction } from "./wfcSolver";

/** What a cell lost tiles to without anything else before it. */
export type WfcRoot<T extends string> =
  /** `allow` fixes this cell. */
  | { readonly kind: "fixed"; readonly cell: Readonly<Vec2>; readonly tiles: readonly T[] }
  /** The cell is at the edge of the map, and `edges` say what may be there. */
  | { readonly kind: "edge"; readonly cell: Readonly<Vec2>; readonly tiles: readonly T[] }
  /** The cell is not at the edge of the map, so it cannot have a tile of `onlyAtEdges`. */
  | { readonly kind: "inside"; readonly cell: Readonly<Vec2> }
  /** The cell is outside of the region and stays. */
  | { readonly kind: "around"; readonly cell: Readonly<Vec2>; readonly tiles: readonly T[] }
  /** The solver decided the cell by chance. */
  | { readonly kind: "chosen"; readonly cell: Readonly<Vec2>; readonly tiles: readonly T[] }
  /** The tile was tried here and led nowhere. */
  | { readonly kind: "tried"; readonly cell: Readonly<Vec2> }
  /** Nothing may be next to the tile on a side where the map goes on. */
  | { readonly kind: "alone"; readonly cell: Readonly<Vec2> }
  | { readonly kind: "constraint"; readonly cell: Readonly<Vec2>; readonly constraint: string };

export type WfcReason<T extends string> =
  | WfcRoot<T>
  /** The cell on that side could only have these tiles by then, and none of them may be next to it. */
  | {
      readonly kind: "neighbour";
      readonly cell: Readonly<Vec2>;
      readonly side: WfcSide;
      readonly tiles: readonly T[];
    };

export interface WfcCellExplanation<T extends string> {
  readonly cell: Readonly<Vec2>;
  /** What the cell could still have: one tile in a finished map. */
  readonly left: readonly T[];
  /** The others in the order in which they went. */
  readonly removed: readonly {
    readonly tile: T;
    readonly reason: WfcReason<T>;
    /** The tile would fit the cell of the reason, but not together with the others around it. */
    readonly isTogether: boolean;
  }[];
  /** Where it began: all that had to be so for these tiles to go, the nearest first. */
  readonly roots: readonly WfcRoot<T>[];
  /** The same for those that are `isTogether`: what they cannot be together with. What is fixed comes first. */
  readonly together: readonly WfcRoot<T>[];
  /** Of a finished map: those of `isTogether` that would fit all around them. Chance or a constraint kept them out. */
  readonly fitting: readonly T[];
  /** Cells along a side of a pattern; 1 for rules about neighbours. */
  readonly size: number;
}

export interface WfcExplanation<T extends string> {
  readonly outcome: "ok" | "impossible" | "limit";
  /** The cell that was asked for, or the one of the contradiction. Of a failure, as it was at the first contradiction. */
  readonly cell?: WfcCellExplanation<T>;
  /** The first one, if there is no result. */
  readonly contradiction?: {
    /** The cells that show it. */
    readonly cells: readonly Readonly<Vec2>[];
    /** The constraint that could not hold any more; undefined if a cell had no tile left. */
    readonly constraint?: string;
    readonly count?: BrokenCount;
  };
}

/**
 * Says why: solves the same again with the same seed and takes down what removed every tile. `cell` is the one to explain,
 * in the coordinates of the map. Takes longer than solving and much more memory, so it is for tools.
 */
export const explainWfc = <const T extends string>(
  options: WfcOptions<T> | WfcRegionOptions<T>,
  cell?: Readonly<Vec2>,
): WfcExplanation<T> => finish(explainWfcSteps(options, cell));

const SIDES: readonly WfcSide[] = ["right", "below", "left", "above"];

export function* explainWfcSteps<const T extends string>(
  options: WfcOptions<T> | WfcRegionOptions<T>,
  wanted?: Readonly<Vec2>,
): Steps<WfcExplanation<T>> {
  const { problem, isKept } = "region" in options ? regionTask(options) : mapTask(options);
  const { model, width, height, where, frame, constraints } = problem;
  if (wanted) {
    check("the x of the cell", wanted.x, 0, frame.width - 1);
    check("the y of the cell", wanted.y, 0, frame.height - 1);
  }
  const log = new Removals();
  let first:
    | { readonly log: Removals; readonly what: Contradiction; readonly empty: number | undefined }
    | undefined;
  const result = yield* solveSteps({
    ...problem,
    watch: {
      log,
      contradicted(what, empty) {
        first ??= { log: log.copy(), what, empty };
      },
    },
  });
  const outcome = result.ok ? "ok" : result.reason;
  const failed = result.ok ? undefined : first;
  const then = failed?.log ?? log;

  const { size, count, names, values, lists, starts } = model;
  const [columns, rows] = problem.periodic
    ? [width, height]
    : [width - size + 1, height - size + 1];
  const placeOf = (cell: number) => where(cell % columns, Math.floor(cell / columns));
  const positions = new Map<number, number>();
  for (let i = 0; i < then.length; i++) {
    positions.set((then.cells[i] as number) * count + (then.patterns[i] as number), i);
    if (i % 65_536 === 65_535) yield;
  }
  const goneAt = (cell: number, p: number) => positions.get(cell * count + p) ?? Infinity;
  /** Tiles that the cell could still have before removal number `time`, at a place within its patterns. */
  const tilesOf = (cell: number, time: number, offset = 0): T[] => {
    const found = new Set<number>();
    for (let p = 0; p < count; p++) {
      if (goneAt(cell, p) >= time) found.add(values[p * size * size + offset] as number);
    }
    return [...found].sort((a, b) => a - b).map((tile) => names[tile] as T);
  };
  const rootOf = (time: number): WfcRoot<T> | undefined => {
    const [cell, cause] = [then.cells[time] as number, then.causes[time] as number];
    if (cause >= 0) return undefined;
    const at = placeOf(cell);
    if (cause === EDGE) return { kind: "alone", cell: at };
    if (cause === TRIED) return { kind: "tried", cell: at };
    if (cause === CHOSEN)
      return { kind: "chosen", cell: at, tiles: tilesOf(cell, chosenEnd(time)) };
    if (cause <= ALLOWED) {
      const index = (ALLOWED - cause) % (width * height);
      const [x, y] = [index % width, Math.floor(index / width)];
      const isEdge = ALLOWED - cause !== index;
      const place = where(x, y);
      const isInside =
        place.x > 0 && place.y > 0 && place.x < frame.width - 1 && place.y < frame.height - 1;
      if (isEdge && isInside) return { kind: "inside", cell: place };
      const kind = isEdge ? "edge" : isKept(x, y) ? "around" : "fixed";
      const limit = isEdge ? problem.edges : problem.allow;
      const tiles = (limit?.(x, y) ?? []) as readonly T[];
      return { kind, cell: place, tiles };
    }
    const index = CONSTRAINT - cause;
    const name = constraintNames[index] as string;
    return { kind: "constraint", cell: at, constraint: name };
  };
  /** A choice removes all others of its cell in a row. */
  const chosenEnd = (time: number) => {
    let end = time;
    while (then.causes[end] === CHOSEN && then.cells[end] === then.cells[time]) end++;
    return end;
  };
  const constraintNames = constraints.map((constraint) => constraintName(constraint));

  /** Follows removals back to where they began. */
  const rootsOf = function* (times: readonly number[], near: Vec2): Steps<WfcRoot<T>[]> {
    const seen = new Set(times);
    const waiting = [...times];
    const roots = new Map<string, WfcRoot<T>>();
    for (let time = waiting.pop(), work = 0; time !== undefined; time = waiting.pop()) {
      const root = rootOf(time);
      if (root) {
        roots.set(
          JSON.stringify([root.kind, root.cell, "constraint" in root && root.constraint]),
          root,
        );
        continue;
      }
      const cause = then.causes[time] as number;
      const [from, side] = [cause >> 2, cause & 3];
      const back = (side + 2) & 3;
      const p = then.patterns[time] as number;
      const list = lists[back] as Int32Array;
      const end = (starts[back] as Int32Array)[p + 1] as number;
      for (let k = (starts[back] as Int32Array)[p] as number; k < end; k++) {
        const before = goneAt(from, list[k] as number);
        if (before >= time || seen.has(before)) continue;
        seen.add(before);
        waiting.push(before);
      }
      if (++work % 4096 === 0) yield;
    }
    const distance = ({ cell }: WfcRoot<T>) => (cell.x - near.x) ** 2 + (cell.y - near.y) ** 2;
    return [...roots.values()].sort(
      (a, b) => distance(a) - distance(b) || a.cell.y - b.cell.y || a.cell.x - b.cell.x,
    );
  };

  /** Whether none of the reason's tiles is ever in its place while this tile is at the cell. */
  const excludes = (reason: WfcReason<T>, tile: number, at: Readonly<Vec2>): boolean => {
    // At another cell it is about another tile of the square.
    if (reason.kind === "inside") return reason.cell.x === at.x && reason.cell.y === at.y;
    if (!("tiles" in reason)) return true;
    const near = (d: number, side: number) =>
      frame.periodic && Math.abs(d) > side / 2 ? d - Math.sign(d) * side : d;
    const dx = near(reason.cell.x - at.x, frame.width);
    const dy = near(reason.cell.y - at.y, frame.height);
    if (dx === 0 && dy === 0) return true;
    const others = new Set(reason.tiles.map((name) => names.indexOf(name)));
    if (Math.abs(dx) + Math.abs(dy) === 1) {
      const side = DX.findIndex((x, i) => x === dx && DY[i] === dy);
      const fits = pairsOf(model);
      return ![...others].some((b) => fits[(side * names.length + tile) * names.length + b]);
    }
    for (let p = 0; p < count; p++) {
      for (let i = 0; i < size * size; i++) {
        if (values[p * size * size + i] !== tile) continue;
        const [x, y] = [(i % size) + dx, Math.floor(i / size) + dy];
        if (x < 0 || y < 0 || x >= size || y >= size) continue;
        if (others.has(values[(p * size + y) * size + x] as number)) return false;
      }
    }
    // Further away than a pattern reaches, only others in between can be the reason.
    return Math.max(Math.abs(dx), Math.abs(dy)) < size;
  };

  /** Whether the finished map with this tile at a place still has only patterns that there are. */
  const fitsAround = (x: number, y: number, tile: T): boolean => {
    const area = size * size;
    const value = names.indexOf(tile);
    for (let i = 0; i < area; i++) {
      let [cx, cy] = [x - (i % size), y - Math.floor(i / size)];
      if (problem.periodic) [cx, cy] = [(cx + columns) % columns, (cy + rows) % rows];
      if (cx < 0 || cy < 0 || cx >= columns || cy >= rows) continue;
      const cell = cy * columns + cx;
      let now = 0;
      while (goneAt(cell, now) !== Infinity) now++;
      let isKnown = false;
      for (let p = 0; p < count && !isKnown; p++) {
        isKnown = values[p * area + i] === value;
        for (let j = 0; j < area && isKnown; j++) {
          isKnown = j === i || values[p * area + j] === values[now * area + j];
        }
      }
      if (!isKnown) return false;
    }
    return true;
  };

  const explainCell = function* (at: Readonly<Vec2>): Steps<WfcCellExplanation<T> | undefined> {
    let found: readonly [number, number] | undefined;
    for (let y = 0; y < height && !found; y++) {
      for (let x = 0; x < width; x++) {
        const place = where(x, y);
        if (place.x === at.x && place.y === at.y) found = [x, y];
      }
    }
    if (!found) return undefined;
    const [x, y] = found;
    const [cx, cy] = [Math.min(x, columns - 1), Math.min(y, rows - 1)];
    const cell = cy * columns + cx;
    const offset = (y - cy) * size + x - cx;
    // A tile is gone with the last pattern that has it.
    const last = new Map<number, number>();
    const times = new Map<T, number[]>();
    for (let p = 0; p < count; p++) {
      const tile = values[p * size * size + offset] as number;
      const time = goneAt(cell, p);
      last.set(tile, Math.max(last.get(tile) ?? -1, time));
      if (time === Infinity) continue;
      const name = names[tile] as T;
      times.set(name, [...(times.get(name) ?? []), time]);
    }
    const removed = [...last]
      .filter(([, time]) => time !== Infinity)
      .sort(([, a], [, b]) => a - b)
      .map(([tile, time]) => {
        const cause = then.causes[time] as number;
        const reason: WfcReason<T> = rootOf(time) ?? {
          kind: "neighbour",
          cell: placeOf(cause >> 2),
          side: SIDES[((cause & 3) + 2) & 3] as WfcSide,
          tiles: tilesOf(cause >> 2, time),
        };
        return { tile: names[tile] as T, reason, isTogether: !excludes(reason, tile, at) };
      });
    const togetherTiles = removed.flatMap(({ tile, isTogether }) => (isTogether ? [tile] : []));
    const together = yield* rootsOf(
      togetherTiles.flatMap((tile) => times.get(tile) ?? []),
      at,
    );
    const isFixed = ({ kind }: WfcRoot<T>) => Number(kind === "fixed");
    return {
      cell: at,
      left: tilesOf(cell, Infinity, offset),
      removed,
      roots: yield* rootsOf([...times.values()].flat(), at),
      together: [...together].sort((a, b) => isFixed(b) - isFixed(a)),
      fitting: result.ok ? togetherTiles.filter((tile) => fitsAround(x, y, tile)) : [],
      size,
    };
  };

  const shown =
    wanted ??
    (failed && (failed.empty === undefined ? failed.what.cells[0] : placeOf(failed.empty)));
  const cell = shown && (yield* explainCell(shown));
  return {
    outcome,
    ...(cell && { cell }),
    ...(failed && {
      contradiction: {
        cells: failed.what.cells,
        ...(failed.what.constraint !== undefined && { constraint: failed.what.constraint }),
        ...(failed.what.count && { count: failed.what.count }),
      },
    }),
  };
}

export type WfcLocale = "zh-CN" | "en";

export interface WfcWordsOptions {
  readonly locale: WfcLocale;
  /** What people call a tile. Default: its name. */
  readonly nameOf?: (tile: string) => string;
  /** Also says where it began. Default true. */
  readonly roots?: boolean;
}

const MOST_NAMED = 4;
/** People fixed these cells, so they can do something about each of them. */
const MOST_FIXED = 8;

const WORDS = {
  "zh-CN": {
    at: ({ x, y }: Readonly<Vec2>) => `(${x}, ${y})`,
    quote: (tile: string) => `「${tile}」`,
    list: (items: readonly string[]) => items.join("、"),
    more: (n: number) => `等 ${n} 种`,
    side: { right: "右边", below: "下边", left: "左边", above: "上边" },
    limit: "尝试次数用完了，没有找到结果，换一个种子可能成功。第一次走不通的地方：",
    empty: (at: string) => `${at} 放不下任何瓦片`,
    broken: (name: string, cells: string) => `要求「${name}」无法再满足，看这些格子：${cells}`,
    few: (name: string, cells: number, limit: number) =>
      `要求「${name}」最少要 ${limit} 格，但最多只有 ${cells} 格能放`,
    many: (name: string, cells: number, limit: number) =>
      `要求「${name}」最多只能有 ${limit} 格，但已经有 ${cells} 格只能放它`,
    left: (at: string, tiles: string) => `${at} 还能放${tiles}`,
    is: (at: string, tile: string) => `${at} 是${tile}`,
    neighbour: (side: string, at: string, has: string, gone: string) =>
      `${side}的 ${at} 只能是${has}，所以这一格放不了${gone}`,
    fixed: (at: string, has: string, gone: string) => `${at} 固定为${has}，所以这一格放不了${gone}`,
    edge: (at: string, has: string, gone: string) =>
      `${at} 在地图边缘，只能放${has}，所以这一格放不了${gone}`,
    inside: (gone: string) => `${gone}只能在地图边缘`,
    around: (at: string, has: string, gone: string) =>
      `区域外的 ${at} 是${has}，保持不变，所以这一格放不了${gone}`,
    chosen: (has: string, gone: string) => `这一格随机选中了${has}，所以排除了${gone}`,
    tried: (gone: string) => `试过${gone}，后面无法继续`,
    together: (gone: string, others: string) =>
      `这一格放${gone}时，无法同时和这些格子拼上：${others}`,
    placed: (at: string, has: string) => `${at} 的${has}`,
    leftAt: (at: string) => `${at} 剩下的瓦片`,
    insideAt: (at: string) => `不在地图边缘的 ${at}`,
    moreCells: (n: number) => `等 ${n} 处`,
    unknown: (gone: string, size: number) =>
      `这一格换成${gone}，就会出现样本里没有的 ${size} × ${size} 小块`,
    fitting: (gone: string) => `这一格换成${gone}也能和周围拼上`,
    alone: (gone: string) => `放了${gone}，再往外就没有瓦片能接上：样本里要画出它们四周的瓦片`,
    constraint: (name: string, gone: string) => `要求「${name}」排除了${gone}`,
    roots: (items: string) => `起因：${items}`,
    rootFixed: (at: string, has: string) => `${at} 固定为${has}`,
    rootEdge: (at: string, has: string) => `地图边缘的 ${at} 只能放${has}`,
    rootInside: (at: string) => `${at} 不在地图边缘`,
    rootAround: (at: string, has: string) => `区域外的 ${at} 是${has}`,
    rootChosen: (at: string, has: string) => `${at} 随机选中了${has}`,
    rootTried: (at: string) => `${at} 试过的瓦片无法继续`,
    rootAlone: "样本太小，有些瓦片再往外没有能接上的瓦片",
    rootConstraint: (name: string) => `要求「${name}」`,
    separator: "；",
    moreRoots: (n: number) => `另外 ${n} 处`,
  },
  en: {
    at: ({ x, y }: Readonly<Vec2>) => `(${x}, ${y})`,
    quote: (tile: string) => `"${tile}"`,
    list: (items: readonly string[]) => items.join(", "),
    more: (n: number) => `(${n} in all)`,
    side: { right: "on the right", below: "below", left: "on the left", above: "above" },
    limit:
      "Nothing was found within the limits; another seed may work. The first place that led nowhere:",
    empty: (at: string) => `No tile fits at ${at}`,
    broken: (name: string, cells: string) =>
      `The constraint "${name}" cannot hold any more; see ${cells}`,
    few: (name: string, cells: number, limit: number) =>
      `The constraint "${name}" needs at least ${limit} cells, and only ${cells} can still have it`,
    many: (name: string, cells: number, limit: number) =>
      `The constraint "${name}" allows at most ${limit} cells, and ${cells} already have to have it`,
    left: (at: string, tiles: string) => `${at} can be ${tiles}`,
    is: (at: string, tile: string) => `${at} is ${tile}`,
    neighbour: (side: string, at: string, has: string, gone: string) =>
      `${at} ${side} can only be ${has}, which rules out ${gone} here`,
    fixed: (at: string, has: string, gone: string) =>
      `${at} is fixed to ${has}, which rules out ${gone} here`,
    edge: (at: string, has: string, gone: string) =>
      `${at} is at the edge of the map and can only be ${has}, which rules out ${gone} here`,
    inside: (gone: string) => `${gone} may only be at the edge of the map`,
    around: (at: string, has: string, gone: string) =>
      `${at} outside of the region stays ${has}, which rules out ${gone} here`,
    chosen: (has: string, gone: string) =>
      `This cell was chosen by chance to be ${has}, which rules out ${gone}`,
    tried: (gone: string) => `${gone} was tried and led nowhere`,
    together: (gone: string, others: string) =>
      `None of ${gone} fits here together with all of these: ${others}`,
    placed: (at: string, has: string) => `${has} at ${at}`,
    leftAt: (at: string) => `the tiles left at ${at}`,
    insideAt: (at: string) => `${at}, which is not at the edge of the map`,
    moreCells: (n: number) => ` (${n} in all)`,
    unknown: (gone: string, size: number) =>
      `With ${gone} here there would be a ${size}x${size} square that no sample has`,
    fitting: (gone: string) => `${gone} would also fit all that is around here`,
    alone: (gone: string) => `The rules are too few: with ${gone} here, nothing fits further out`,
    constraint: (name: string, gone: string) => `The constraint "${name}" rules out ${gone}`,
    roots: (items: string) => `It began with: ${items}`,
    rootFixed: (at: string, has: string) => `${at} is fixed to ${has}`,
    rootEdge: (at: string, has: string) => `${at} at the edge of the map can only be ${has}`,
    rootInside: (at: string) => `${at} is not at the edge of the map`,
    rootAround: (at: string, has: string) => `${at} outside of the region is ${has}`,
    rootChosen: (at: string, has: string) => `${at} was chosen by chance to be ${has}`,
    rootTried: (at: string) => `what was tried at ${at} led nowhere`,
    rootAlone:
      "the rules have tiles that nothing can be next to, which usually means that the sample is too small",
    rootConstraint: (name: string) => `the constraint "${name}"`,
    separator: "; ",
    moreRoots: (n: number) => `${n} more`,
  },
} as const;

/** An explanation as sentences, the most important first. */
export function explanationText<T extends string>(
  { outcome, cell, contradiction }: WfcExplanation<T>,
  { locale, nameOf = (tile) => tile, roots: withRoots = true }: WfcWordsOptions,
): string[] {
  const words = WORDS[locale];
  const tilesText = (tiles: readonly string[]): string => {
    // Turned forms of one tile have one name.
    const names = [...new Set(tiles.map(nameOf))];
    const some = words.list(names.slice(0, MOST_NAMED).map(words.quote));
    return names.length > MOST_NAMED ? `${some} ${words.more(names.length)}` : some;
  };
  const lines: string[] = outcome === "limit" ? [words.limit] : [];
  if (contradiction?.constraint !== undefined) {
    const { constraint, cells, count } = contradiction;
    const places = words.list(cells.slice(0, MOST_NAMED).map(words.at));
    if (count) lines.push(words[count.kind](constraint, count.cells, count.limit));
    else lines.push(words.broken(constraint, places));
  }
  if (!cell) return lines;
  const at = words.at(cell.cell);
  const { left } = cell;
  const isDecided = outcome === "ok" && left.length === 1;
  if (left.length === 0) lines.push(words.empty(at));
  else lines.push(words[isDecided ? "is" : "left"](at, tilesText(left)));

  // One sentence per reason, with all tiles that went for it.
  const groups = new Map<string, { readonly reason: WfcReason<T>; readonly gone: T[] }>();
  const together: T[] = [];
  for (const { tile, reason, isTogether } of cell.removed) {
    if (isTogether) {
      together.push(tile);
      continue;
    }
    const constraint = "constraint" in reason && reason.constraint;
    const key = JSON.stringify([reason.kind, reason.cell, constraint]);
    const group = groups.get(key);
    // The last time a neighbour removed something, it could have the fewest tiles.
    if (group) groups.set(key, { reason, gone: [...group.gone, tile] });
    else groups.set(key, { reason, gone: [tile] });
  }
  for (const { reason, gone: tiles } of groups.values()) {
    const gone = tilesText(tiles);
    switch (reason.kind) {
      case "neighbour": {
        const has = tilesText(reason.tiles);
        lines.push(words.neighbour(words.side[reason.side], words.at(reason.cell), has, gone));
        break;
      }
      case "fixed":
      case "edge":
      case "around":
        lines.push(words[reason.kind](words.at(reason.cell), tilesText(reason.tiles), gone));
        break;
      case "chosen":
        lines.push(words.chosen(tilesText(reason.tiles), gone));
        break;
      case "constraint":
        lines.push(words.constraint(reason.constraint, gone));
        break;
      default:
        lines.push(words[reason.kind](gone));
    }
  }
  if (together.length > 0 && outcome === "ok") {
    const [fitting, unknown] = [true, false].map((fits) =>
      together.filter((tile) => cell.fitting.includes(tile) === fits),
    ) as [T[], T[]];
    if (unknown.length > 0) lines.push(words.unknown(tilesText(unknown), cell.size));
    if (fitting.length > 0) lines.push(words.fitting(tilesText(fitting)));
  } else if (together.length > 0) {
    const causes = cell.together.flatMap((root) => {
      if (root.kind === "alone") return [];
      if (root.kind === "constraint") return words.rootConstraint(root.constraint);
      const place = words.at(root.cell);
      if (root.kind === "inside") return words.insideAt(place);
      return root.kind === "tried"
        ? words.leftAt(place)
        : words.placed(place, tilesText(root.tiles));
    });
    // A constraint or a tile can be the cause at several cells.
    const others = [...new Set(causes)];
    const fixed = cell.together.filter(({ kind }) => kind === "fixed").length;
    const most = Math.max(MOST_NAMED, Math.min(MOST_FIXED, fixed));
    const some = words.list(others.slice(0, most));
    const text = others.length > most ? `${some}${words.moreCells(others.length)}` : some;
    const gone = tilesText(together);
    lines.push(others.length > 0 ? words.together(gone, text) : words.alone(gone));
  }
  if (!withRoots) return lines;
  // Squares at the edge of a sample lead nowhere, which only matters if nothing was found.
  const isCause = ({ kind }: WfcRoot<T>) => outcome !== "ok" || kind !== "alone";
  const roots = cell.roots.filter(isCause).map((root) => {
    const place = words.at(root.cell);
    switch (root.kind) {
      case "fixed":
        return words.rootFixed(place, tilesText(root.tiles));
      case "edge":
        return words.rootEdge(place, tilesText(root.tiles));
      case "inside":
        return words.rootInside(place);
      case "around":
        return words.rootAround(place, tilesText(root.tiles));
      case "chosen":
        return words.rootChosen(place, tilesText(root.tiles));
      case "tried":
        return words.rootTried(place);
      case "alone":
        return words.rootAlone;
      case "constraint":
        return words.rootConstraint(root.constraint);
    }
  });
  const texts = [...new Set(roots)];
  if (texts.length > 0) {
    const some = texts.slice(0, MOST_NAMED);
    if (texts.length > MOST_NAMED) some.push(words.moreRoots(texts.length - MOST_NAMED));
    lines.push(words.roots(some.join(words.separator)));
  }
  return lines;
}
