import { createRng, type Rect } from "@takten/math";

import { CORRIDOR, DOOR, findRegions, type Grid, type GridView } from "./grid";
import { check, failure, type Failure } from "./result";
import { attemptRandom, between, type Random } from "./seed";
import { shuffle } from "./tables";

declare const ROOM: unique symbol;
/** An index into `rooms` of one map. */
export type RoomId = number & { readonly [ROOM]: true };
export const roomId = (index: number): RoomId => index as RoomId;

export type RoomLink = readonly [RoomId, RoomId];

/** Rooms and the ways between them: a `Dungeon`, a `RoomPlan`, a `TemplateMap`, or your own. */
export interface RoomGraph {
  readonly rooms: readonly unknown[];
  readonly links: readonly RoomLink[];
}

export interface RoomExit {
  readonly room: RoomId;
  /** Index into `links`. */
  readonly link: number;
}

/** The neighbours of every room. */
export function roomExits({ rooms, links }: RoomGraph): readonly (readonly RoomExit[])[] {
  const out = rooms.map((): RoomExit[] => []);
  links.forEach(([a, b], link) => {
    const [p, q] = [out[a], out[b]];
    if (!p || !q) {
      throw new RangeError(
        `[procgen] link ${link} joins the rooms ${a} and ${b} of ${rooms.length}`,
      );
    }
    p.push({ room: b, link });
    q.push({ room: a, link });
  });
  return out;
}

/** Links between a room and the others; -1 where there is no way. `closed` links cannot be used. */
export const roomDistances = (
  graph: RoomGraph,
  from: RoomId,
  closed?: ReadonlySet<number>,
): readonly number[] => distancesOver(roomExits(graph), from, closed);

function distancesOver(
  exits: readonly (readonly RoomExit[])[],
  from: RoomId,
  closed?: ReadonlySet<number>,
): number[] {
  check("the room to start from", from, 0, exits.length - 1);
  const out = exits.map(() => -1);
  out[from] = 0;
  const queue = [from];
  // `queue` grows while it is walked.
  for (const room of queue) {
    for (const exit of exits[room] as readonly RoomExit[]) {
      if (out[exit.room] !== -1 || closed?.has(exit.link)) continue;
      out[exit.room] = (out[room] as number) + 1;
      queue.push(exit.room);
    }
  }
  return out;
}

/** A shortest way as rooms, both ends included; undefined if there is none. */
export function roomPath(graph: RoomGraph, from: RoomId, to: RoomId): RoomId[] | undefined {
  const exits = roomExits(graph);
  const distance = distancesOver(exits, to);
  if (distance[from] === -1) return undefined;
  const path = [from];
  for (let room = from; room !== to;) {
    const next = (exits[room] as readonly RoomExit[]).find(
      (exit) => distance[exit.room] === (distance[room] as number) - 1,
    ) as RoomExit;
    room = next.room;
    path.push(room);
  }
  return path;
}

/** Rooms with one exit. */
export const deadEnds = (graph: RoomGraph): RoomId[] =>
  roomExits(graph).flatMap((exits, room) => (exits.length === 1 ? [roomId(room)] : []));

/** The room farthest from another one, for a goal or a treasure. */
export function farthestRoom(graph: RoomGraph, from: RoomId): RoomId {
  const distance = roomDistances(graph, from);
  return roomId(distance.indexOf(Math.max(...distance)));
}

export interface AreaGraph extends RoomGraph {
  /** The rooms of the dungeon with their numbers, then every connected piece of corridor as a room of its own. */
  readonly rooms: readonly { readonly kind: "room" | "corridor" }[];
  /** The cell of the door that makes each link. */
  readonly doors: readonly { readonly x: number; readonly y: number }[];
}

/**
 * What is really connected in a dungeon. Corridors of `roomsAndCorridors` may meet, so a lock on one of its `links` can be
 * walked around; a lock on a link of this graph is a closed door in the grid.
 */
export function areaGraph(dungeon: {
  readonly grid: Grid;
  readonly rooms: readonly Rect[];
}): AreaGraph {
  const { grid, rooms } = dungeon;
  const { width, cells } = grid;
  const corridors = findRegions(grid, (cell) => cell === CORRIDOR);
  const roomAt = new Int32Array(cells.length).fill(-1);
  rooms.forEach((r, index) => {
    for (let y = r.y; y < r.y + r.height; y++) {
      roomAt.fill(index, y * width + r.x, y * width + r.x + r.width);
    }
  });
  const links: RoomLink[] = [];
  const doors: { readonly x: number; readonly y: number }[] = [];
  cells.forEach((cell, i) => {
    if (cell !== DOOR) return;
    let room = -1;
    let corridor = 0;
    for (const j of [i + 1, i + width, i - 1, i - width]) {
      room = Math.max(room, roomAt[j] as number);
      corridor = Math.max(corridor, corridors.labels[j] as number);
    }
    links.push([roomId(room), roomId(rooms.length + corridor - 1)]);
    doors.push({ x: i % width, y: Math.floor(i / width) });
  });
  return {
    rooms: [
      ...rooms.map(() => ({ kind: "room" as const })),
      ...corridors.sizes.map(() => ({ kind: "corridor" as const })),
    ],
    links,
    doors,
  };
}

export interface PlanOptions {
  readonly seed: number;
  readonly rooms: number;
  /** Rooms on the way from the start to the goal, both included. It stays the shortest way. */
  readonly mainPath: number;
  /** Most rooms in a branch off the main path. Default 3. */
  readonly branch?: number;
  /** Extra links between neighbours, as a share of those possible, 0 to 1. Default 0. */
  readonly loops?: number;
  /** The plan fits into this many rooms. Default: as large as needed, up to `rooms`. */
  readonly width?: number;
  readonly height?: number;
  /** Fresh starts. Default 200. */
  readonly attempts?: number;
}

export interface RoomPlan extends RoomGraph {
  readonly ok: true;
  /** Places on a grid: linked rooms are next to each other. The leftmost is at x 0, the topmost at y 0. */
  readonly rooms: readonly { readonly x: number; readonly y: number }[];
  readonly width: number;
  readonly height: number;
  readonly start: RoomId;
  /** Has one exit. */
  readonly goal: RoomId;
  readonly mainPath: readonly RoomId[];
}

/** Rooms on a grid: a main path from the start to the goal, with branches and loops. `digPlan` makes a map of it. */
export function planRooms(options: PlanOptions): RoomPlan | Failure<"no-space"> {
  const { seed, rooms, mainPath, branch = 3, loops = 0, attempts = 200 } = options;
  const { width = rooms, height = rooms } = options;
  check("rooms", rooms, 2, 500);
  check("mainPath", mainPath, 2, rooms);
  check("branch", branch, 0, rooms);
  check("loops", loops, 0, 1, false);
  check("width", width, 1, 500);
  check("height", height, 1, 500);
  check("attempts", attempts, 1, 1e5);
  let most = 0;
  for (let attempt = 0; attempt < attempts; attempt++) {
    const random = attemptRandom(seed, attempt);
    const plan = tryPlan({ rooms, mainPath, branch, loops, width, height }, random);
    if (typeof plan !== "number") return plan;
    most = Math.max(most, plan);
  }
  return failure(
    "no-space",
    seed,
    `planRooms: at most ${most} of ${rooms} rooms (\`mainPath\` ${mainPath}, \`branch\` ${branch}) fit into ${width}x${height} in ${attempts} attempts`,
  );
}

const DX = [1, 0, -1, 0];
const DY = [0, 1, 0, -1];

/** The plan, or how many rooms fit. */
function tryPlan(
  options: Required<Omit<PlanOptions, "seed" | "attempts">>,
  random: Random,
): RoomPlan | number {
  const { rooms: wanted, mainPath, branch, loops, width, height } = options;
  const at = new Map<number, RoomId>();
  const rooms: { readonly x: number; readonly y: number; readonly depth: number }[] = [];
  const links: RoomLink[] = [];
  const key = (x: number, y: number) => (y + 1) * (width + 2) + x + 1;
  const free = (x: number, y: number) =>
    x >= 0 && y >= 0 && x < width && y < height && !at.has(key(x, y));
  const add = (x: number, y: number, depth: number): RoomId => {
    const id = roomId(rooms.length);
    rooms.push({ x, y, depth });
    at.set(key(x, y), id);
    return id;
  };
  const neighbours = (x: number, y: number) =>
    DX.filter((dx, i) => at.has(key(x + dx, y + (DY[i] as number)))).length;
  /** Adds a room next to another, rather where it touches no others. */
  const grow = (room: RoomId, depth: number): RoomId | undefined => {
    const { x, y } = rooms[room] as { readonly x: number; readonly y: number };
    const places = DX.map((dx, i) => ({ x: x + dx, y: y + (DY[i] as number) })).filter((p) =>
      free(p.x, p.y),
    );
    if (places.length === 0) return undefined;
    shuffle(places, random);
    const airy = places.find((p) => neighbours(p.x, p.y) === 1);
    const place = (random() < 0.8 ? airy : undefined) ?? (places[0] as (typeof places)[number]);
    const next = add(place.x, place.y, depth);
    links.push([room, next]);
    return next;
  };

  const start = add(between(random, 0, width - 1), between(random, 0, height - 1), 0);
  const path = [start];
  while (path.length < mainPath) {
    const next = grow(path[path.length - 1] as RoomId, 0);
    if (next === undefined) return rooms.length;
    path.push(next);
  }
  const goal = path[path.length - 1] as RoomId;
  // Rooms that a branch may start from or go on from.
  const open = path.filter((room) => room !== goal && branch > 0);
  while (rooms.length < wanted) {
    if (open.length === 0) return rooms.length;
    const k = Math.floor(random() * open.length);
    const room = open[k] as RoomId;
    const depth = (rooms[room] as { readonly depth: number }).depth + 1;
    const next = grow(room, depth);
    if (next === undefined) open.splice(k, 1);
    else if (depth < branch) open.push(next);
  }

  if (loops > 0) {
    const linked = new Set(links.map(([a, b]) => Math.min(a, b) * wanted + Math.max(a, b)));
    const extra: RoomLink[] = [];
    rooms.forEach(({ x, y }, a) => {
      for (const other of [at.get(key(x + 1, y)), at.get(key(x, y + 1))]) {
        if (other === undefined || a === goal || other === goal) continue;
        if (!linked.has(Math.min(a, other) * wanted + Math.max(a, other))) {
          extra.push([roomId(a), other]);
        }
      }
    });
    shuffle(extra, random);
    for (const link of extra.slice(0, Math.round(extra.length * loops))) {
      links.push(link);
      if (roomDistances({ rooms, links }, start)[goal] !== mainPath - 1) links.pop();
    }
  }
  const left = Math.min(...rooms.map((r) => r.x));
  const top = Math.min(...rooms.map((r) => r.y));
  return {
    ok: true,
    rooms: rooms.map(({ x, y }) => ({ x: x - left, y: y - top })),
    width: Math.max(...rooms.map((r) => r.x)) - left + 1,
    height: Math.max(...rooms.map((r) => r.y)) - top + 1,
    links,
    start,
    goal,
    mainPath: path,
  };
}

/** What a kind of room needs. */
export interface RoomRule {
  /** How many rooms: a number, or the fewest and the most. */
  readonly count: number | readonly [min: number, max: number];
  /** Links from the start. */
  readonly distance?: readonly [min: number, max: number];
  /** Only rooms with one exit, or only others. */
  readonly deadEnd?: boolean;
  /** Links between two rooms of this kind, at least. */
  readonly apart?: number;
  /** Anything else, such as the size of the room. */
  readonly allow?: (room: RoomId) => boolean;
}

export interface AssignOptions<K extends string> {
  readonly seed: number;
  readonly graph: RoomGraph;
  readonly start: RoomId;
  readonly rules: Readonly<Record<K, RoomRule>>;
  /** Choices tried before it gives up. Default 20000. */
  readonly maxTries?: number;
}

export type Assigned<K extends string> =
  | {
      readonly ok: true;
      /** The kind of every room; undefined for those that no rule wanted. */
      readonly kinds: readonly (K | undefined)[];
      readonly roomsOf: Readonly<Record<K, readonly RoomId[]>>;
    }
  /** `impossible`: no seed helps. `limit`: none was found within `maxTries`. */
  | Failure<"impossible" | "limit">;

/** Decides which rooms are shops, treasure rooms or the boss, by rules. Every room gets at most one kind. */
export function assignRooms<const K extends string>(options: AssignOptions<K>): Assigned<K> {
  const { seed, graph, start, rules, maxTries = 20_000 } = options;
  check("maxTries", maxTries, 1, 1e8);
  const exits = roomExits(graph);
  const fromStart = distancesOver(exits, start);
  const random = createRng(seed);
  const kinds = (Object.keys(rules) as K[]).sort();
  const wanted = kinds.map((kind) => {
    const rule: RoomRule = rules[kind];
    const [min, max] = typeof rule.count === "number" ? [rule.count, rule.count] : rule.count;
    check(`the count of "${kind}"`, min, 0, 1e6);
    check(`the largest count of "${kind}"`, max, min, 1e6);
    const { distance: [near, far] = [0, Infinity], apart = 1, deadEnd, allow } = rule;
    const rooms = graph.rooms.flatMap((_, index) => {
      const room = roomId(index);
      const d = fromStart[room] as number;
      const fits =
        d >= near &&
        d <= far &&
        (deadEnd === undefined ||
          deadEnd === ((exits[room] as readonly RoomExit[]).length === 1)) &&
        (allow?.(room) ?? true);
      return fits ? [room] : [];
    });
    return { kind, min, count: between(random, min, max), apart, rooms: shuffle(rooms, random) };
  });
  for (const { kind, min, rooms } of wanted) {
    if (rooms.length >= min) continue;
    return failure(
      "impossible",
      seed,
      `assignRooms: rule "${kind}" needs ${min} rooms, but only ${rooms.length} of ${graph.rooms.length} fit it`,
    );
  }

  const taken = new Map<RoomId, K>();
  const roomsOf = new Map<K, RoomId[]>(kinds.map((kind) => [kind, []]));
  const distanceOf = new Map<RoomId, readonly number[]>();
  const apartFrom = (room: RoomId, other: RoomId) => {
    let d = distanceOf.get(room);
    if (!d) distanceOf.set(room, (d = distancesOver(exits, room)));
    return d[other] === -1 ? Infinity : (d[other] as number);
  };
  type Wanted = (typeof wanted)[number];
  const fits = ({ kind, apart }: Wanted, room: RoomId) =>
    !taken.has(room) &&
    (apart <= 1 || (roomsOf.get(kind) as RoomId[]).every((o) => apartFrom(o, room) >= apart));

  let tries = 0;
  let hardest: K | undefined;
  /** Places what is still missing, the kind with the fewest places left first. */
  const place = (): "done" | "stuck" | "limit" => {
    let next: Wanted | undefined;
    let places: RoomId[] = [];
    for (const w of wanted) {
      const missing = w.min - (roomsOf.get(w.kind) as RoomId[]).length;
      if (missing <= 0) continue;
      const possible = w.rooms.filter((room) => fits(w, room));
      if (possible.length < missing) {
        hardest = w.kind;
        return "stuck";
      }
      if (!next || possible.length < places.length) {
        next = w;
        places = possible;
      }
    }
    if (!next) return "done";
    const own = roomsOf.get(next.kind) as RoomId[];
    // Rooms of one kind are interchangeable: only later ones are tried after the last.
    const last = own.length > 0 ? next.rooms.indexOf(own[own.length - 1] as RoomId) : -1;
    for (const room of places) {
      if (next.rooms.indexOf(room) < last) continue;
      if (++tries > maxTries) return "limit";
      taken.set(room, next.kind);
      own.push(room);
      const result = place();
      if (result !== "stuck") return result;
      own.pop();
      taken.delete(room);
    }
    hardest ??= next.kind;
    return "stuck";
  };
  const result = place();
  if (result !== "done") {
    const all = kinds.map((kind) => `"${kind}"`).join(", ");
    return result === "stuck"
      ? failure(
          "impossible",
          seed,
          `assignRooms: the rules ${all} exclude each other; "${hardest}" found no room`,
        )
      : failure(
          "limit",
          seed,
          `assignRooms: ${maxTries} tries for ${all}; "${hardest}" was the hardest to place`,
        );
  }
  // Those beyond the fewest, as far as there is room.
  for (const w of wanted) {
    const own = roomsOf.get(w.kind) as RoomId[];
    for (const room of w.rooms) {
      if (own.length >= w.count) break;
      if (!fits(w, room)) continue;
      taken.set(room, w.kind);
      own.push(room);
    }
  }
  return {
    ok: true,
    kinds: graph.rooms.map((_, index) => taken.get(roomId(index))),
    roomsOf: Object.fromEntries(
      [...roomsOf].map(([kind, rooms]) => [kind, rooms.sort((a, b) => a - b)]),
    ) as Record<K, RoomId[]>,
  };
}

export interface LocksOptions<L extends string> {
  readonly seed: number;
  readonly graph: RoomGraph;
  readonly start: RoomId;
  readonly goal: RoomId;
  /** In the order in which the player opens them. */
  readonly locks: readonly L[];
  /** Where keys may be. Default: anywhere but at the start. */
  readonly keyRoom?: (room: RoomId, lock: L) => boolean;
  /** Choices of links to try. Default 100. */
  readonly attempts?: number;
}

export interface Lock<L extends string> {
  readonly lock: L;
  /** Index into `links` of the graph. Without it, the goal cannot be reached. */
  readonly link: number;
  /** Where the key is. It can be reached through the locks before this one only. */
  readonly keyRoom: RoomId;
}

export type Locks<L extends string> =
  | { readonly ok: true; readonly locks: readonly Lock<L>[] }
  | Failure<"too-few-links" | "no-key-room">;

/**
 * Locks links on the way to the goal and hides the keys before them, so that the player can always get on and never walk
 * around a lock. Only links without a way around can be locked: with many loops there may be too few.
 */
export function placeLocks<const L extends string>(options: LocksOptions<L>): Locks<L> {
  const { seed, graph, start, goal, locks, attempts = 100 } = options;
  const { keyRoom = (room) => room !== start } = options;
  check("attempts", attempts, 1, 1e5);
  const exits = roomExits(graph);
  if (distancesOver(exits, start)[goal] === -1) {
    throw new Error(`[procgen] placeLocks: there is no way from room ${start} to room ${goal}`);
  }
  // In the order in which every way to the goal passes them.
  const gates = graph.links
    .map((_, link) => ({ link, reach: distancesOver(exits, start, new Set([link])) }))
    .filter(({ reach }) => reach[goal] === -1)
    .map(({ link, reach }) => ({ link, before: reach.filter((d) => d !== -1).length, reach }))
    .sort((a, b) => a.before - b.before);
  if (gates.length < locks.length) {
    return failure(
      "too-few-links",
      seed,
      `placeLocks: ${locks.length} locks (${locks.join(", ")}), but only ${gates.length} links between room ${start} and room ${goal} have no way around them`,
    );
  }
  let stuck: L | undefined;
  for (let attempt = 0; attempt < attempts; attempt++) {
    const random = attemptRandom(seed, attempt);
    const chosen = shuffle(
      gates.map((_, i) => i),
      random,
    )
      .slice(0, locks.length)
      .sort((a, b) => a - b);
    const placed: Lock<L>[] = [];
    for (const [i, lock] of locks.entries()) {
      const { link, reach } = gates[chosen[i] as number] as (typeof gates)[number];
      const earlier = i > 0 ? gates[chosen[i - 1] as number]?.reach : undefined;
      const allowed = graph.rooms.flatMap((_, index) =>
        reach[index] !== -1 && keyRoom(roomId(index), lock) ? [roomId(index)] : [],
      );
      // Behind the lock before, if possible, and at the end of a branch.
      const fresh = allowed.filter((room) => earlier?.[room] === -1);
      const places = fresh.length > 0 ? fresh : allowed;
      const ends = places.filter((room) => (exits[room] as readonly RoomExit[]).length === 1);
      const from = ends.length > 0 ? ends : places;
      if (from.length === 0) {
        stuck = lock;
        break;
      }
      placed.push({ lock, link, keyRoom: from[Math.floor(random() * from.length)] as RoomId });
    }
    if (placed.length === locks.length) return { ok: true, locks: placed };
  }
  return failure(
    "no-key-room",
    seed,
    `placeLocks: no room before lock "${stuck}" may hold its key, in ${attempts} choices of links`,
  );
}

/** Whether a cell can be reached from another one while some cells, such as locked doors, are closed. */
export function canReach(
  grid: GridView,
  from: { readonly x: number; readonly y: number },
  to: { readonly x: number; readonly y: number },
  closed: readonly { readonly x: number; readonly y: number }[] = [],
): boolean {
  const cells = Uint32Array.from(grid.cells);
  for (const { x, y } of closed) cells[y * grid.width + x] = 0;
  const { labels } = findRegions({ ...grid, cells });
  const label = labels[from.y * grid.width + from.x];
  return label !== 0 && label === labels[to.y * grid.width + to.x];
}
