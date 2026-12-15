import {
  roomDistances,
  roomExits,
  roomId,
  type RoomExit,
  type RoomGraph,
  type RoomId,
  type RoomLink,
} from "./graph";
import { createGrid, DOOR, FLOOR, WALL, type CellAt, type Grid } from "./grid";
import { check, failure, type Failure } from "./result";
import { attemptRandom, type Random } from "./seed";
import { shuffle } from "./tables";
import { finish, type Steps } from "./steps";

export interface TemplateDef {
  /**
   * One character per cell: `#` wall, `.` floor, `+` door, a space is not part of the room. Others come from `legend`.
   * Doors are on the outside, with floor opposite; everything else there must be wall.
   */
  readonly rows: readonly string[];
  /** How often it is chosen where several fit. Default 1; with 0 it is only used for `min`. */
  readonly weight?: number;
  /** Fewest and most in a map. Default 0 and no limit. */
  readonly min?: number;
  readonly max?: number;
  /** Fewest links from the start. Default 0. */
  readonly distance?: number;
  /**
   * Only leads to other rooms: it is taken out again where nothing follows, and does not count for `rooms`. Default
   * false.
   */
  readonly passage?: boolean;
  /** May also be used in quarter turns. Default false. */
  readonly turn?: boolean;
  /** May also be used mirrored. Default false. */
  readonly mirror?: boolean;
}

export interface TemplatesOptions<T extends string> {
  readonly seed: number;
  /** Size of the map. */
  readonly width: number;
  readonly height: number;
  readonly templates: Readonly<Record<T, TemplateDef>>;
  /** The first room, in the middle of the map. */
  readonly start: NoInfer<T>;
  /** How many rooms, besides passages. */
  readonly rooms: number;
  /** Cells of other characters, 0 to 255: `{ c: 10 }` for a chest. */
  readonly legend?: Readonly<Record<string, number>>;
  /** Share of the doors that happen to face each other that are opened into loops, 0 to 1. Default 0. */
  readonly loops?: number;
  /** Fresh starts. Default 100. */
  readonly attempts?: number;
}

export interface TemplateRoom<T extends string> {
  readonly template: T;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  /** Quarter turns clockwise, after mirroring left and right. */
  readonly turns: number;
  readonly mirrored: boolean;
}

export interface TemplateMap<T extends string> extends RoomGraph {
  readonly ok: true;
  /** Doors that lead nowhere are walls. */
  readonly grid: Grid;
  /** The start is room 0. */
  readonly rooms: readonly TemplateRoom<T>[];
  readonly links: readonly RoomLink[];
  /** The two doors of each link, next to each other. Rooms touch nowhere else. */
  readonly doors: readonly (readonly [CellAt, CellAt])[];
}

interface Door extends CellAt {
  /** 0 right, 1 down, 2 left, 3 up. */
  readonly side: number;
}

interface Shape<T extends string> {
  readonly template: T;
  readonly width: number;
  readonly height: number;
  /** -1 where the room is not. */
  readonly cells: Int16Array;
  readonly doors: readonly Door[];
  readonly turns: number;
  readonly mirrored: boolean;
}

const DX = [1, 0, -1, 0];
const DY = [0, 1, 0, -1];

function readRows(
  name: string,
  rows: readonly string[],
  legend: Readonly<Record<string, number>>,
): { readonly width: number; readonly height: number; readonly cells: Int16Array } {
  const height = rows.length;
  const width = Math.max(0, ...rows.map((row) => row.length));
  check(`the width of template "${name}"`, width, 1, 1000);
  const cells = new Int16Array(width * height).fill(-1);
  rows.forEach((row, y) => {
    for (let x = 0; x < row.length; x++) {
      const char = row[x] as string;
      const cell =
        char === " "
          ? -1
          : Object.hasOwn(legend, char)
            ? legend[char]
            : { "#": WALL, ".": FLOOR, "+": DOOR }[char];
      if (cell === undefined) {
        throw new Error(
          `[procgen] template "${name}" (${x}, ${y}): "${char}" is not in \`legend\``,
        );
      }
      cells[y * width + x] = cell;
    }
  });
  return { width, height, cells };
}

function doorsOf(name: string, shape: Pick<Shape<string>, "width" | "height" | "cells">): Door[] {
  const { width, height, cells } = shape;
  const at = (x: number, y: number) =>
    x < 0 || y < 0 || x >= width || y >= height ? -1 : (cells[y * width + x] as number);
  const doors: Door[] = [];
  cells.forEach((cell, i) => {
    if (cell <= WALL) return;
    const x = i % width;
    const y = Math.floor(i / width);
    const sides = [0, 1, 2, 3].filter((s) => at(x + (DX[s] as number), y + (DY[s] as number)) < 0);
    if (cell !== DOOR) {
      if (sides.length === 0) return;
      // Otherwise two rooms could touch there, and a locked door could be walked around.
      throw new Error(
        `[procgen] template "${name}": (${x}, ${y}) is open to the outside; only walls and doors may be`,
      );
    }
    const side = sides[0];
    if (
      side === undefined ||
      sides.length > 1 ||
      at(x - (DX[side] as number), y - (DY[side] as number)) <= WALL
    ) {
      throw new Error(
        `[procgen] template "${name}": the door at (${x}, ${y}) needs the outside on one side and floor opposite`,
      );
    }
    doors.push({ x, y, side });
  });
  return doors;
}

function shapesOf<T extends string>(
  template: T,
  def: TemplateDef,
  legend: Readonly<Record<string, number>>,
): Shape<T>[] {
  const base = readRows(template, def.rows, legend);
  const shapes = new Map<string, Shape<T>>();
  for (const mirrored of def.mirror ? [false, true] : [false]) {
    for (let turns = 0; turns < (def.turn ? 4 : 1); turns++) {
      const [w, h] = turns % 2 === 0 ? [base.width, base.height] : [base.height, base.width];
      const cells = new Int16Array(w * h);
      for (let y = 0; y < base.height; y++) {
        for (let x = 0; x < base.width; x++) {
          const mx = mirrored ? base.width - 1 - x : x;
          const [tx, ty] = [
            [mx, y],
            [base.height - 1 - y, mx],
            [base.width - 1 - mx, base.height - 1 - y],
            [y, base.width - 1 - mx],
          ][turns] as [number, number];
          cells[ty * w + tx] = base.cells[y * base.width + x] as number;
        }
      }
      const shape = { template, width: w, height: h, cells, turns, mirrored };
      // Turned and mirrored rooms may look the same.
      const key = `${w} ${cells.join()}`;
      if (!shapes.has(key)) shapes.set(key, { ...shape, doors: doorsOf(template, shape) });
    }
  }
  return [...shapes.values()];
}

/** Joins rooms made by hand at their doors, from the start outwards. */
export const joinTemplates = <const T extends string>(
  options: TemplatesOptions<T>,
): TemplateMap<T> | Failure<"no-fit"> => finish(joinTemplatesSteps(options));

export function* joinTemplatesSteps<const T extends string>(
  options: TemplatesOptions<T>,
): Steps<TemplateMap<T> | Failure<"no-fit">> {
  const { seed, width, height, templates, start, rooms, legend = {} } = options;
  const { loops = 0, attempts = 100 } = options;
  check("rooms", rooms, 1, 1000);
  check("loops", loops, 0, 1, false);
  check("attempts", attempts, 1, 1e5);
  for (const [char, cell] of Object.entries(legend)) check(`legend "${char}"`, cell, 0, 255);
  // Sorted, so that their order in the source does not matter.
  const names = (Object.keys(templates) as T[]).sort();
  const parts = new Map(
    names.map((name) => {
      const def: TemplateDef = templates[name];
      const { weight = 1, min = 0, max = Infinity, distance = 0, passage = false } = def;
      if (passage && (min > 0 || name === start)) {
        throw new Error(
          `[procgen] template "${name}" is a passage, so it has no \`min\` and is no start`,
        );
      }
      check(`the weight of template "${name}"`, weight, 0, 1e9, false);
      check(`min of template "${name}"`, min, 0, rooms);
      check(`max of template "${name}"`, max, min, Infinity, false);
      const shapes = shapesOf(name, def, legend);
      return [name, { weight, min, max, distance, passage, shapes }];
    }),
  );
  if (!parts.has(start)) throw new Error(`[procgen] there is no template "${start}"`);
  const needed = names.reduce(
    (sum, name) => sum + Math.max(0, (parts.get(name)?.min ?? 0) - (name === start ? 1 : 0)),
    1,
  );
  if (needed > rooms) {
    throw new RangeError(`[procgen] the templates' \`min\` need ${needed} rooms, not ${rooms}`);
  }
  let problem = "";
  for (let attempt = 0; attempt < attempts; attempt++) {
    const builder = new Builder(width, height, parts, attemptRandom(seed, attempt));
    const result = builder.build(start, rooms, loops);
    if (typeof result !== "string") return result;
    problem = result;
    yield;
  }
  return failure(
    "no-fit",
    seed,
    `joinTemplates: ${attempts} attempts in ${width}x${height}; the last one had ${problem}`,
  );
}

interface Part<T extends string> {
  readonly weight: number;
  readonly min: number;
  readonly max: number;
  readonly distance: number;
  readonly passage: boolean;
  readonly shapes: readonly Shape<T>[];
}

interface OpenDoor extends Door {
  readonly room: RoomId;
}

class Builder<T extends string> {
  private readonly grid: Grid;
  private readonly used: Uint8Array;
  readonly rooms: TemplateRoom<T>[] = [];
  private readonly shapes: Shape<T>[] = [];
  /** Rooms besides passages. */
  private counted = 0;
  private readonly depth: number[] = [];
  readonly links: RoomLink[] = [];
  private readonly doors: (readonly [CellAt, CellAt])[] = [];
  private readonly open: OpenDoor[] = [];
  private readonly counts = new Map<T, number>();

  constructor(
    width: number,
    height: number,
    private readonly parts: ReadonlyMap<T, Part<T>>,
    private readonly random: Random,
  ) {
    this.grid = createGrid(width, height);
    this.used = new Uint8Array(width * height);
  }

  /** The map, or what went wrong. */
  build(start: T, wanted: number, loops: number): TemplateMap<T> | string {
    const { grid, random, parts } = this;
    const shapes = parts.get(start)?.shapes as readonly Shape<T>[];
    const first = shapes[Math.floor(random() * shapes.length)] as Shape<T>;
    const x = Math.floor((grid.width - first.width) / 2);
    const y = Math.floor((grid.height - first.height) / 2);
    if (!this.fits(first, x, y)) return `no space for the start "${start}"`;
    this.place(first, x, y, 0);
    /** Doors where nothing fitted, for now. */
    const tried: OpenDoor[] = [];
    while (this.counted < wanted) {
      if (this.open.length === 0) {
        const missing = this.missing();
        const rule = missing.length > 0 ? ` and no place for "${missing.join('", "')}"` : "";
        return `${this.counted} of ${wanted} rooms${rule}`;
      }
      const k = Math.floor(random() * this.open.length);
      const door = this.open[k] as OpenDoor;
      this.open[k] = this.open[this.open.length - 1] as OpenDoor;
      this.open.pop();
      if (!this.extend(door, wanted - this.counted)) tried.push(door);
      // A new room may be deep enough for what did not fit before.
      else this.open.push(...tried.splice(0));
    }
    this.open.push(...tried);
    this.closeDoors(loops);
    return this.withoutStubs();
  }

  private missing(): T[] {
    return [...this.parts].flatMap(([name, part]) =>
      Array.from({ length: Math.max(0, part.min - (this.counts.get(name) ?? 0)) }, () => name),
    );
  }

  private extend(door: OpenDoor, left: number): boolean {
    const depth = (this.depth[door.room] as number) + 1;
    const missing = this.missing();
    const onlyMissing = missing.length >= left;
    const choices: { readonly name: T; readonly weight: number }[] = [];
    for (const [name, part] of this.parts) {
      if (depth < part.distance || (this.counts.get(name) ?? 0) >= part.max) continue;
      const isMissing = missing.includes(name);
      if (onlyMissing && !isMissing && !part.passage) continue;
      // At the end passages are only tried where no missing room fits, or they would take its space.
      const weight = isMissing ? (onlyMissing ? 1e12 : Math.max(part.weight, 1e-3)) : part.weight;
      if (weight > 0) choices.push({ name, weight });
    }
    while (choices.length > 0) {
      let roll = this.random() * choices.reduce((sum, c) => sum + c.weight, 0);
      let at = 0;
      while (
        at < choices.length - 1 &&
        (roll -= (choices[at] as (typeof choices)[number]).weight) >= 0
      ) {
        at++;
      }
      const { name } = choices.splice(at, 1)[0] as (typeof choices)[number];
      if (this.attach(door, this.parts.get(name)?.shapes as readonly Shape<T>[], left, depth)) {
        return true;
      }
    }
    return false;
  }

  private attach(
    door: OpenDoor,
    shapes: readonly Shape<T>[],
    left: number,
    depth: number,
  ): boolean {
    const ways = shapes.flatMap((shape) =>
      shape.doors.filter((d) => d.side === (door.side + 2) % 4).map((d) => ({ shape, door: d })),
    );
    for (const way of shuffle(ways, this.random)) {
      // A dead end as the last open door would end the map too early.
      if (left > 1 && way.shape.doors.length === 1 && this.open.length === 0) continue;
      const x = door.x + (DX[door.side] as number) - way.door.x;
      const y = door.y + (DY[door.side] as number) - way.door.y;
      if (!this.fits(way.shape, x, y)) continue;
      const room = this.place(way.shape, x, y, depth);
      const other = this.open.findIndex(
        (d) =>
          d.room === room &&
          d.side === way.door.side &&
          d.x === x + way.door.x &&
          d.y === y + way.door.y,
      );
      this.link(door, this.open.splice(other, 1)[0] as OpenDoor);
      return true;
    }
    return false;
  }

  private link(a: OpenDoor, b: OpenDoor): void {
    this.links.push([a.room, b.room]);
    this.doors.push([
      { x: a.x, y: a.y },
      { x: b.x, y: b.y },
    ]);
  }

  private fits({ width, height, cells }: Shape<T>, x: number, y: number): boolean {
    const { grid, used } = this;
    if (x < 0 || y < 0 || x + width > grid.width || y + height > grid.height) return false;
    return cells.every(
      (cell, i) => cell < 0 || !used[(y + Math.floor(i / width)) * grid.width + x + (i % width)],
    );
  }

  private place(shape: Shape<T>, x: number, y: number, depth: number): RoomId {
    const { grid, used } = this;
    const { template, width, height, turns, mirrored } = shape;
    shape.cells.forEach((cell, i) => {
      if (cell < 0) return;
      const at = (y + Math.floor(i / width)) * grid.width + x + (i % width);
      used[at] = 1;
      grid.cells[at] = cell;
    });
    const room = roomId(this.rooms.length);
    this.rooms.push({ template, x, y, width, height, turns, mirrored });
    this.shapes.push(shape);
    if (!this.parts.get(template)?.passage) this.counted++;
    this.depth.push(depth);
    this.counts.set(template, (this.counts.get(template) ?? 0) + 1);
    for (const d of shape.doors) this.open.push({ room, x: x + d.x, y: y + d.y, side: d.side });
    return room;
  }

  private closeDoors(loops: number): void {
    const { grid, open, random } = this;
    const at = new Map(open.map((d) => [d.y * grid.width + d.x, d]));
    for (const door of open) {
      const index = door.y * grid.width + door.x;
      if (!at.has(index)) continue;
      at.delete(index);
      const x = door.x + (DX[door.side] as number);
      const there = (door.y + (DY[door.side] as number)) * grid.width + x;
      const other = x < 0 || x >= grid.width ? undefined : at.get(there);
      if (other && other.side === (door.side + 2) % 4 && random() < loops) {
        this.link(door, other);
        if (this.farEnough()) {
          at.delete(there);
          continue;
        }
        this.links.pop();
        this.doors.pop();
      }
      grid.cells[index] = WALL;
    }
  }

  /** The map without passages that lead nowhere; passages that led only to those go too. */
  private withoutStubs(): TemplateMap<T> {
    const { grid, rooms, parts } = this;
    const exits = roomExits(this);
    const left = exits.map((list) => list.length);
    const isStub = (room: number) =>
      (left[room] as number) < 2 &&
      (parts.get((rooms[room] as TemplateRoom<T>).template)?.passage ?? false);
    const stubs = rooms.flatMap((_, room) => (isStub(room) ? [room] : []));
    const removed = new Set<number>(stubs);
    // `removed` grows while it is walked.
    for (const room of removed) {
      const { x, y, width } = rooms[room] as TemplateRoom<T>;
      (this.shapes[room] as Shape<T>).cells.forEach((cell, i) => {
        const at = (y + Math.floor(i / width)) * grid.width + x + (i % width);
        if (cell >= 0) grid.cells[at] = WALL;
      });
      for (const exit of exits[room] as readonly RoomExit[]) {
        left[exit.room] = (left[exit.room] as number) - 1;
        for (const door of this.doors[exit.link] as readonly [CellAt, CellAt]) {
          grid.cells[door.y * grid.width + door.x] = WALL;
        }
        if (isStub(exit.room)) removed.add(exit.room);
      }
    }
    const ids = new Map<number, RoomId>();
    rooms.forEach((_, room) => {
      if (!removed.has(room)) ids.set(room, roomId(ids.size));
    });
    const links: RoomLink[] = [];
    const doors = this.doors.filter((_, link) => {
      const [a, b] = this.links[link] as RoomLink;
      const [p, q] = [ids.get(a), ids.get(b)];
      if (p === undefined || q === undefined) return false;
      links.push([p, q]);
      return true;
    });
    return { ok: true, grid, rooms: rooms.filter((_, room) => ids.has(room)), links, doors };
  }

  private farEnough(): boolean {
    const distance = roomDistances({ rooms: this.rooms, links: this.links }, roomId(0));
    return this.rooms.every(
      (room, i) => (distance[i] as number) >= (this.parts.get(room.template)?.distance ?? 0),
    );
  }
}
