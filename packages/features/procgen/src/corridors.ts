import type { Rect } from "@takten/math";

import { CORRIDOR, DOOR, FLOOR, WALL, type Grid } from "./grid";
import type { Random } from "./seed";
import { createPace, type Steps } from "./steps";

/** Walls between two rooms: one for each of them, and one that a corridor can always pass through. */
export const ROOM_GAP = 3;

const TURN = 4;
/** Corridors rather stay apart than meet, so that a map keeps its ways. */
const ON_CORRIDOR = 6;
const BESIDE_CORRIDOR = 4;
const BESIDE_DOOR = 12;

export function fillRoom({ width, cells }: Grid, room: Rect, cell = FLOOR): void {
  for (let y = room.y; y < room.y + room.height; y++) {
    cells.fill(cell, y * width + room.x, y * width + room.x + room.width);
  }
}

export const centre = (r: Rect) => ({
  x: r.x + Math.floor(r.width / 2),
  y: r.y + Math.floor(r.height / 2),
});

/** A place outside of a room, the door to it, and the step from the door to the place. */
interface Exit {
  readonly outside: number;
  readonly door: number;
  readonly step: number;
  readonly cost: number;
}

/**
 * Digs corridors between rooms that are `ROOM_GAP` apart from each other and from the sides of the grid. There is always a
 * wall between a corridor and a room, apart from doors. Takes the shortest way with few turns (A*).
 */
export function* digCorridorsSteps(
  grid: Grid,
  rooms: readonly Rect[],
  links: readonly (readonly [number, number])[],
  random: Random,
): Steps<void> {
  const { width, cells } = grid;
  /** Rooms and the walls around them, and the outermost cells. */
  const blocked = new Uint8Array(cells.length);
  for (let i = 0; i < cells.length; i++) {
    const x = i % width;
    if (x === 0 || x === width - 1 || i < width || i >= cells.length - width) blocked[i] = 1;
  }
  for (const { x, y, width: w, height: h } of rooms) {
    for (let row = y - 1; row <= y + h; row++) {
      blocked.fill(1, row * width + x - 1, row * width + x + w + 1);
    }
  }
  const steps = [1, width, -1, -width];
  const beside = (i: number, cell: number) => steps.some((s) => cells[i + s] === cell);

  const exitsOf = (room: Rect): Exit[] => {
    const out: Exit[] = [];
    const middle = centre(room);
    const add = (x: number, y: number, step: number) => {
      const door = y * width + x;
      const outside = door + step;
      if (blocked[outside]) return;
      const off = Math.abs(x - middle.x) + Math.abs(y - middle.y);
      const along = step === 1 || step === -1 ? Math.abs(y - middle.y) : Math.abs(x - middle.x);
      out.push({
        outside,
        door,
        step,
        cost: along + (off > 0 && beside(door, DOOR) ? BESIDE_DOOR : 0) + Math.floor(random() * 2),
      });
    };
    for (let x = room.x; x < room.x + room.width; x++) {
      add(x, room.y - 1, -width);
      add(x, room.y + room.height, width);
    }
    for (let y = room.y; y < room.y + room.height; y++) {
      add(room.x - 1, y, -1);
      add(room.x + room.width, y, 1);
    }
    return out;
  };

  // A state is a cell and whether the corridor runs up and down there. `seen` tells the searches apart.
  const cost = new Int32Array(cells.length * 2);
  const seen = new Int32Array(cells.length * 2);
  const from = new Int32Array(cells.length * 2);
  const pace = createPace(1024);
  for (let search = 1; search <= links.length; search++) {
    const [a, b] = links[search - 1] as readonly [number, number];
    const target = rooms[b] as Rect;
    const starts = exitsOf(rooms[a] as Rect);
    const ends = new Map<number, Exit>();
    for (const exit of exitsOf(target)) {
      const known = ends.get(exit.outside);
      if (!known || exit.cost < known.cost) ends.set(exit.outside, exit);
    }
    /** Never more than the true rest: steps to the ring around the room's walls. */
    const rest = (i: number): number => {
      const x = i % width;
      const y = (i - x) / width;
      const dx = Math.max(target.x - x, x - (target.x + target.width - 1), 0);
      const dy = Math.max(target.y - y, y - (target.y + target.height - 1), 0);
      return Math.max(0, dx + dy - 2);
    };
    const buckets: number[][] = [];
    const push = (state: number, c: number, via: number) => {
      if (seen[state] === search && c >= (cost[state] as number)) return;
      seen[state] = search;
      cost[state] = c;
      from[state] = via;
      (buckets[c + rest(state >> 1)] ??= []).push(state);
    };
    const isUpright = (step: number) => (step === width || step === -width ? 1 : 0);
    const entry = (i: number): number =>
      1 + (cells[i] === CORRIDOR ? ON_CORRIDOR : beside(i, CORRIDOR) ? BESIDE_CORRIDOR : 0);
    for (const { outside, step, cost: c } of starts) {
      push(2 * outside + isUpright(step), c + entry(outside), -1);
    }
    let best = Infinity;
    let last = -1;
    for (let f = 0; f < buckets.length && f < best; f++) {
      const bucket = buckets[f];
      for (let state = bucket?.pop(); state !== undefined; state = bucket?.pop()) {
        const i = state >> 1;
        const upright = state & 1;
        const c = cost[state] as number;
        if (c + rest(i) !== f) continue;
        if (pace(1)) yield;
        const end = ends.get(i);
        if (end) {
          const total = c + end.cost + (isUpright(end.step) === upright ? 0 : TURN);
          if (total < best) {
            best = total;
            last = state;
          }
        }
        for (const step of steps) {
          const next = i + step;
          if (blocked[next]) continue;
          const turned = isUpright(step) !== upright;
          push(2 * next + isUpright(step), c + entry(next) + (turned ? TURN : 0), state);
        }
      }
    }
    if (last < 0) throw new Error(`[procgen] no way between the rooms ${a} and ${b}`);
    const door = (exit: Exit) => {
      if (cells[exit.door] === WALL) cells[exit.door] = DOOR;
    };
    door(ends.get(last >> 1) as Exit);
    let state = last;
    for (;;) {
      cells[state >> 1] = CORRIDOR;
      const before = from[state] as number;
      if (before < 0) break;
      state = before;
    }
    const first = starts
      .filter((s) => s.outside === state >> 1 && isUpright(s.step) === (state & 1))
      .reduce((p, q) => (q.cost < p.cost ? q : p));
    door(first);
    yield;
  }
}
