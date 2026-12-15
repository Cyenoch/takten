import { createRng, type Rect } from "@takten/math";

import { centre, digCorridorsSteps, fillRoom, ROOM_GAP } from "./corridors";
import { roomId, type RoomGraph, type RoomLink, type RoomPlan } from "./graph";
import { CORRIDOR, createGrid, DOOR, type Grid } from "./grid";
import { check, failure, MAX_SIDE, type Failure } from "./result";
import { between, type Random } from "./seed";
import { finish, type Steps } from "./steps";

export interface Dungeon extends RoomGraph {
  readonly ok: true;
  /** `WALL`, `FLOOR`, `CORRIDOR` and `DOOR`. The outermost cells are walls, and rooms are entered through doors only. */
  readonly grid: Grid;
  readonly rooms: readonly Rect[];
  /**
   * Pairs of rooms that a corridor was dug between. Every room can be reached from every other one. Corridors may meet:
   * see `areaGraph`.
   */
  readonly links: readonly RoomLink[];
}

interface Size {
  readonly seed: number;
  readonly width: number;
  readonly height: number;
  /** Cells of a side. Default 4. */
  readonly minRoom?: number;
  /** Default 10. */
  readonly maxRoom?: number;
}

export interface RoomsOptions extends Size {
  readonly rooms: number;
  /** Fewer than this is a failure. Default: `rooms`. */
  readonly minRooms?: number;
  /** Wall cells between rooms, at least 3: corridors need them. Default 3. */
  readonly gap?: number;
  /** Places tried in total. Default 100 per room. */
  readonly attempts?: number;
  /** Corridors beyond those needed, as a share of them, so that there are loops. Default 0.15. */
  readonly loops?: number;
}

export interface BspOptions extends Size {
  /** Splits on the way from the whole map to a room. Default 4: up to 16 rooms. */
  readonly depth?: number;
}

const distance = (a: Rect, b: Rect): number => {
  const p = centre(a);
  const q = centre(b);
  return Math.abs(p.x - q.x) + Math.abs(p.y - q.y);
};

function checkSize({ width, height, minRoom = 4, maxRoom = 10 }: Size): void {
  check("minRoom", minRoom, 1, 1000);
  check("maxRoom", maxRoom, minRoom, 1000);
  check("width", width, 3, MAX_SIDE);
  check("height", height, 3, MAX_SIDE);
}

function* buildSteps(
  { width, height }: Size,
  random: Random,
  rooms: readonly Rect[],
  links: readonly RoomLink[],
): Steps<Dungeon> {
  const grid = createGrid(width, height);
  for (const room of rooms) fillRoom(grid, room);
  yield* digCorridorsSteps(grid, rooms, links, random);
  return { ok: true, grid, rooms, links };
}

/** Rooms at random places, joined to their closest neighbours. */
export const roomsAndCorridors = (options: RoomsOptions): Dungeon | Failure<"too-few-rooms"> =>
  finish(roomsAndCorridorsSteps(options));

export function* roomsAndCorridorsSteps(
  options: RoomsOptions,
): Steps<Dungeon | Failure<"too-few-rooms">> {
  checkSize(options);
  const { seed, width, height, rooms: wanted, minRoom = 4, maxRoom = 10 } = options;
  const { gap = ROOM_GAP, loops = 0.15, minRooms = wanted, attempts = wanted * 100 } = options;
  check("rooms", wanted, 1, 1000);
  check("minRooms", minRooms, 1, wanted);
  check("gap", gap, ROOM_GAP, 100);
  check("attempts", attempts, 1, 1e7);
  check("loops", loops, 0, 10, false);
  const random = createRng(seed);

  const rooms: Rect[] = [];
  for (let i = 0; i < attempts && rooms.length < wanted; i++) {
    if (i % 64 === 63) yield;
    const w = between(random, minRoom, maxRoom);
    const h = between(random, minRoom, maxRoom);
    if (w > width - 2 * ROOM_GAP || h > height - 2 * ROOM_GAP) continue;
    const room = {
      x: between(random, ROOM_GAP, width - ROOM_GAP - w),
      y: between(random, ROOM_GAP, height - ROOM_GAP - h),
      width: w,
      height: h,
    };
    const overlaps = rooms.some(
      (r) =>
        room.x < r.x + r.width + gap &&
        r.x < room.x + w + gap &&
        room.y < r.y + r.height + gap &&
        r.y < room.y + h + gap,
    );
    if (!overlaps) rooms.push(room);
  }
  if (rooms.length < minRooms) {
    return failure(
      "too-few-rooms",
      seed,
      `roomsAndCorridors: only ${rooms.length} of at least ${minRooms} rooms (${minRoom} to ${maxRoom} cells, \`gap\` ${gap}) fit into ${width}x${height} in ${attempts} attempts`,
    );
  }
  const links = yield* linkNeighboursSteps(rooms, loops);
  return yield* buildSteps(options, random, rooms, links);
}

/** The shortest set of links that reaches every room (Prim), then the shortest others between true neighbours. */
function* linkNeighboursSteps(rooms: readonly Rect[], loops: number): Steps<RoomLink[]> {
  const links: RoomLink[] = [];
  const nearest = rooms.map((r) => distance(r, rooms[0] as Rect));
  const via = rooms.map(() => 0);
  const joined = rooms.map((_, i) => i === 0);
  for (let n = 1; n < rooms.length; n++) {
    let next = -1;
    for (let i = 0; i < rooms.length; i++) {
      if (joined[i]) continue;
      if (next < 0 || (nearest[i] as number) < (nearest[next] as number)) next = i;
    }
    joined[next] = true;
    links.push([roomId(via[next] as number), roomId(next)]);
    for (let i = 0; i < rooms.length; i++) {
      const d = distance(rooms[i] as Rect, rooms[next] as Rect);
      if (joined[i] || d >= (nearest[i] as number)) continue;
      nearest[i] = d;
      via[i] = next;
    }
    if (n % 32 === 31) yield;
  }
  const extra = Math.round(links.length * loops);
  if (extra === 0) return links;
  const used = new Set(links.map(([a, b]) => Math.min(a, b) * rooms.length + Math.max(a, b)));
  const rest: { readonly a: number; readonly b: number; readonly d: number }[] = [];
  const centres = rooms.map(centre);
  // No third room lies in the circle between the two (Gabriel graph), so that corridors do not pass by other rooms.
  const areNeighbours = (a: number, b: number): boolean => {
    const p = centres[a] as { readonly x: number; readonly y: number };
    const q = centres[b] as { readonly x: number; readonly y: number };
    return centres.every(
      (c, i) => i === a || i === b || (c.x - p.x) * (c.x - q.x) + (c.y - p.y) * (c.y - q.y) >= 0,
    );
  };
  for (let a = 0; a < rooms.length; a++) {
    for (let b = a + 1; b < rooms.length; b++) {
      if (used.has(a * rooms.length + b) || !areNeighbours(a, b)) continue;
      rest.push({ a, b, d: distance(rooms[a] as Rect, rooms[b] as Rect) });
    }
    yield;
  }
  rest.sort((p, q) => p.d - q.d || p.a - q.a || p.b - q.b);
  for (const { a, b } of rest.slice(0, extra)) links.push([roomId(a), roomId(b)]);
  return links;
}

/** Splits the map again and again and puts a room into every part (binary space partitioning). */
export const bspDungeon = (options: BspOptions): Dungeon | Failure<"too-small"> =>
  finish(bspDungeonSteps(options));

export function* bspDungeonSteps(options: BspOptions): Steps<Dungeon | Failure<"too-small">> {
  checkSize(options);
  const { seed, width, height, minRoom = 4, maxRoom = 10, depth = 4 } = options;
  check("depth", depth, 0, 9);
  const random = createRng(seed);
  // A part holds a room and the gap to its right and below; the map adds the gap on the left and the top.
  const least = minRoom + ROOM_GAP;
  if (width - ROOM_GAP < least || height - ROOM_GAP < least) {
    return failure(
      "too-small",
      seed,
      `bspDungeon: no room of ${minRoom} cells (\`minRoom\`) fits into ${width}x${height}`,
    );
  }
  const rooms: Rect[] = [];
  const links: RoomLink[] = [];

  /** Returns the rooms of the part. */
  const divide = (part: Rect, left: number): number[] => {
    const canX = part.width >= 2 * least;
    const canY = part.height >= 2 * least;
    if (left === 0 || (!canX && !canY)) {
      const w = between(random, minRoom, Math.min(maxRoom, part.width - ROOM_GAP));
      const h = between(random, minRoom, Math.min(maxRoom, part.height - ROOM_GAP));
      const x = part.x + between(random, 0, part.width - ROOM_GAP - w);
      const y = part.y + between(random, 0, part.height - ROOM_GAP - h);
      rooms.push({ x, y, width: w, height: h });
      return [rooms.length - 1];
    }
    const alongX =
      canX && (!canY || part.width > part.height || (part.width === part.height && random() < 0.5));
    const length = alongX ? part.width : part.height;
    const cut = between(random, least, length - least);
    const [a, b] = alongX
      ? [
          { ...part, width: cut },
          { ...part, x: part.x + cut, width: length - cut },
        ]
      : [
          { ...part, height: cut },
          { ...part, y: part.y + cut, height: length - cut },
        ];
    const first = divide(a, left - 1);
    const second = divide(b, left - 1);
    let best: readonly [number, number] = [first[0] as number, second[0] as number];
    for (const i of first) {
      for (const j of second) {
        const d = distance(rooms[i] as Rect, rooms[j] as Rect);
        if (d < distance(rooms[best[0]] as Rect, rooms[best[1]] as Rect)) best = [i, j];
      }
    }
    links.push([roomId(best[0]), roomId(best[1])]);
    return [...first, ...second];
  };
  divide({ x: ROOM_GAP, y: ROOM_GAP, width: width - ROOM_GAP, height: height - ROOM_GAP }, depth);
  yield;
  return yield* buildSteps(options, random, rooms, links);
}

export interface DigPlanOptions {
  readonly seed: number;
  /** Cells of a side. Default 5. */
  readonly minRoom?: number;
  /** Default 9. */
  readonly maxRoom?: number;
}

export interface PlannedDungeon extends Dungeon {
  /** The two doors of each link. */
  readonly doors: readonly (readonly [DoorCell, DoorCell])[];
}
type DoorCell = { readonly x: number; readonly y: number };

/**
 * Makes a map of a plan: rooms keep their numbers, and every link is a corridor of its own that meets no other one. So the
 * map is connected exactly as the plan says, and a lock on a link is a closed door.
 */
export function digPlan(plan: RoomPlan, options: DigPlanOptions): PlannedDungeon {
  const { seed, minRoom = 5, maxRoom = 9 } = options;
  check("minRoom", minRoom, 1, 1000);
  check("maxRoom", maxRoom, minRoom, 1000);
  const random = createRng(seed);
  // A square of the plan: a wall, the room, a wall, and a lane for corridors to the next square.
  const pitch = maxRoom + 3;
  const grid = createGrid(1 + plan.width * pitch, 1 + plan.height * pitch);
  const rooms = plan.rooms.map(({ x, y }): Rect => {
    const width = between(random, minRoom, maxRoom);
    const height = between(random, minRoom, maxRoom);
    return {
      x: 2 + x * pitch + between(random, 0, maxRoom - width),
      y: 2 + y * pitch + between(random, 0, maxRoom - height),
      width,
      height,
    };
  });
  for (const room of rooms) fillRoom(grid, room);
  const doors = plan.links.map(([a, b]): readonly [DoorCell, DoorCell] => {
    const p = plan.rooms[a] as DoorCell;
    const q = plan.rooms[b] as DoorCell;
    const flip = p.x > q.x || p.y > q.y;
    const across = p.y === q.y;
    const first = rooms[flip ? b : a] as Rect;
    const second = rooms[flip ? a : b] as Rect;
    // Written for a link to the right; `put` swaps the axes for one downwards.
    const put = (along: number, side: number, cell: number): DoorCell => {
      const at = across ? { x: along, y: side } : { x: side, y: along };
      grid.cells[at.y * grid.width + at.x] = cell;
      return at;
    };
    const pick = (r: Rect) => {
      const [start, size] = across ? [r.y, r.height] : [r.x, r.width];
      // Not in a corner, where the room has others.
      const inset = size > 2 ? 1 : 0;
      return start + between(random, inset, size - 1 - inset);
    };
    const [from, to] = [pick(first), pick(second)];
    const out = across ? first.x + first.width : first.y + first.height;
    const into = (across ? second.x : second.y) - 1;
    const lane = pitch * ((across ? Math.min(p.x, q.x) : Math.min(p.y, q.y)) + 1);
    for (let i = out; i <= lane; i++) put(i, from, CORRIDOR);
    for (let i = Math.min(from, to); i <= Math.max(from, to); i++) put(lane, i, CORRIDOR);
    for (let i = lane; i <= into; i++) put(i, to, CORRIDOR);
    const ends = [put(out, from, DOOR), put(into, to, DOOR)] as const;
    return flip ? [ends[1], ends[0]] : ends;
  });
  return { ok: true, grid, rooms, links: plan.links, doors };
}
