import type { EntityId, World } from "@takten/ecs";
import type { Rect } from "@takten/math";
import { Transform2D } from "@takten/transform";

import { Collider2D, RigidBody2D } from "../components";
import { Frames, bodyOf, frame, type Frame2D } from "../hierarchy";
import type {
  StaticChunks2D,
  StaticGround2DApi,
  StaticShape2D,
  StaticSource2D,
} from "../staticGround";
import { Grid, sortFound } from "./broadphase";
import type { Colliders } from "./colliders";
import { groundOutline } from "./debugShapes";
import { separateSurfaces } from "./edges";
import { GroundChanges, emptyBounds } from "./groundChanges";
import { GroundChunk } from "./groundChunk";
import { GroundTable, compareChunks, firstNotBefore, type ChunkKey } from "./groundTable";
import { sep } from "./separation";

const MAX_SOURCES = 1 << 24;
const EMPTY_SENSED: readonly GroundSensed[] = [];

/** `GroundChunk`s as boxes for a grid. */
class ChunkBoxes {
  capacity = 0;
  minX = new Float64Array(0);
  minY = new Float64Array(0);
  maxX = new Float64Array(0);
  maxY = new Float64Array(0);

  set(chunks: readonly GroundChunk[]): void {
    if (chunks.length > this.capacity) {
      this.capacity = 2 * chunks.length;
      this.minX = new Float64Array(this.capacity);
      this.minY = new Float64Array(this.capacity);
      this.maxX = new Float64Array(this.capacity);
      this.maxY = new Float64Array(this.capacity);
    }
    chunks.forEach(({ bounds }, i) => {
      this.minX[i] = bounds.minX;
      this.minY[i] = bounds.minY;
      this.maxX[i] = bounds.maxX;
      this.maxY[i] = bounds.maxY;
    });
  }
}

/** Where a sensor meets static ground, or a collider a sensor of it. */
export interface GroundSensed {
  readonly owner: EntityId;
  readonly tag: number;
  /** From the sensor to the other. */
  readonly nx: number;
  readonly ny: number;
  readonly x: number;
  readonly y: number;
}

/**
 * Static ground for every backend. `GroundTable` is the state; everything else follows from it, the sources and the places
 * of the owners, and is brought up to date when it is looked at.
 */
export class StaticGround implements StaticGround2DApi {
  /** Loaded chunks in order. Another array when one of them changed. Valid after `refresh` or `commit`. */
  chunks: readonly GroundChunk[] = [];
  /** Whether one of them has a sensor. */
  hasSensors = false;
  private readonly frames: Frames;
  private readonly c;
  private readonly sources: StaticSource2D[] = [];
  /** Where the owners in the table were. Null for one that was gone: it can become an owner again before the next commit. */
  private owners: ReadonlyMap<EntityId, Frame2D | null> = new Map();
  /** Chunks in `chunks` whose shapes may be others now. */
  private readonly outdated = new Set<GroundChunk>();
  private isStale = false;
  private restores: number;
  private needsCommit = false;
  /** While a source says what is in a chunk. */
  private isAsking = false;
  private readonly changes = new GroundChanges();
  private readonly now = frame();
  private readonly boxes = new ChunkBoxes();
  private readonly grid = new Grid(this.boxes);
  /** Those in the grid: without the empty ones. */
  private solid: readonly GroundChunk[] = [];
  private isGridOld = false;

  constructor(
    private readonly world: World,
    private readonly table: GroundTable,
    /** Null if the backend has static ground, else its name. */
    private readonly unable: string | null,
  ) {
    this.frames = new Frames(world);
    this.c = world.readColumns(Collider2D);
    this.restores = world.restoreCount;
  }

  get version(): number {
    this.refresh();
    return this.changes.version;
  }

  changesSince(version: number, out: Rect[]): boolean {
    this.refresh();
    return this.changes.since(version, out);
  }

  addSource(source: StaticSource2D): StaticChunks2D {
    if (this.unable !== null) {
      throw new Error(`[physics2d] the backend "${this.unable}" has no static ground`);
    }
    const index = this.sources.push(source) - 1;
    if (index >= MAX_SOURCES) throw new Error("[physics2d] too many sources of static ground");
    const { table } = this;
    const isThere = (row: number) => table.source(row) === index && this.isOwner(table.owner(row));
    return {
      put: (owner, cx, cy) => this.put(index, owner, cx, cy),
      remove: (owner, cx, cy) => {
        this.refuseInSource();
        const key = { owner, cx, cy };
        const row = table.find(key);
        if (!table.has(row, key) || !isThere(row)) return;
        table.remove(row);
        this.isStale = true;
      },
      isLoaded: (owner, cx, cy) => {
        this.refuseInSource();
        const key = { owner, cx, cy };
        const row = table.find(key);
        return table.has(row, key) && isThere(row);
      },
      eachLoaded: (owner, visit) => {
        this.refuseInSource();
        const found: (readonly [number, number])[] = [];
        const first = table.find({ owner, cx: -Infinity, cy: -Infinity });
        for (let row = first; row < table.count && table.owner(row) === owner; row++) {
          if (isThere(row)) found.push([table.cx(row), table.cy(row)]);
        }
        for (const [cx, cy] of found) visit(cx, cy);
      },
    };
  }

  private isOwner(entity: EntityId): boolean {
    return this.world.isAlive(entity) && this.world.has(entity, Transform2D);
  }

  private refuseInSource(): void {
    if (!this.isAsking) return;
    throw new Error("[physics2d] shapesOf cannot change static ground, nor look at it");
  }

  private put(source: number, owner: EntityId, cx: number, cy: number): void {
    this.refuseInSource();
    if ((cx | 0) !== cx || (cy | 0) !== cy) {
      throw new Error(`[physics2d] chunk ${cx}, ${cy}: not two integers of 32 bits`);
    }
    if (!this.isOwner(owner)) {
      throw new Error(
        `[physics2d] entity ${owner} has no Transform2D, so it cannot own static ground`,
      );
    }
    const { table } = this;
    const key = { owner, cx, cy };
    let row = table.find(key);
    if (!table.has(row, key)) {
      if (table.isFull) {
        // Chunks of owners that are gone leave it in the next step otherwise.
        table.filter((other) => this.isOwner(table.owner(other)));
        row = table.find(key);
      }
      table.insert(row, key);
    } else if (table.source(row) !== source) {
      throw new Error(
        `[physics2d] chunk ${cx}, ${cy} of entity ${owner} belongs to another source of static ground`,
      );
    }
    table.mark(row, source);
    const { chunks } = this;
    const chunk = chunks[firstNotBefore(chunks.length, (i) => compareChunks(chunks[i]!, key) < 0)];
    if (chunk && compareChunks(chunk, key) === 0) this.outdated.add(chunk);
    this.isStale = true;
  }

  /** Brings `chunks` up to date. Changes nothing in the state. */
  refresh(): void {
    this.refuseInSource();
    const isRestored = this.restores !== this.world.restoreCount;
    if (!isRestored && !this.isStale && this.ownersStay()) return;
    // Set first: if a source throws, the next call tries again.
    this.isStale = true;
    this.needsCommit = true;
    const places = new Map<EntityId, Frame2D | null>();
    const { chunks, table } = this;
    const next: GroundChunk[] = [];
    let k = 0;
    for (let row = 0; row < table.count; row++) {
      const key = table.keyOf(row);
      const { cx, cy, owner } = key;
      let place = places.get(owner);
      if (place === undefined) {
        place = this.placeOf(owner);
        places.set(owner, place);
      }
      if (!place) continue;
      let old = chunks[k];
      while (old && compareChunks(old, key) < 0) old = chunks[++k];
      const known =
        old &&
        compareChunks(old, key) === 0 &&
        !this.outdated.has(old) &&
        !(isRestored && (table.isMarked(row) || table.hash(row) !== old.hash))
          ? old
          : undefined;
      if (known) {
        next.push(isSamePlace(known.place, place) ? known : known.movedTo(place));
      } else {
        next.push(GroundChunk.of(owner, cx, cy, place, this.shapesOf(row, key)));
      }
    }
    this.owners = places;
    if (next.length !== chunks.length || next.some((chunk, i) => chunk !== chunks[i])) {
      this.changes.compare(
        chunks,
        next,
        (a, b) => a.hash === b.hash && isSamePlace(a.place, b.place),
      );
      this.chunks = next;
      this.hasSensors = next.some((chunk) => chunk.hasSensors);
      this.isGridOld = true;
    }
    this.outdated.clear();
    this.isStale = false;
    this.restores = this.world.restoreCount;
  }

  private shapesOf(row: number, { cx, cy, owner }: ChunkKey): readonly StaticShape2D[] {
    const source = this.sources[this.table.source(row)];
    if (!source) {
      throw new Error(
        `[physics2d] static ground of entity ${owner}: its source was not added at startup`,
      );
    }
    this.isAsking = true;
    try {
      return source.shapesOf(owner, cx, cy);
    } finally {
      this.isAsking = false;
    }
  }

  private ownersStay(): boolean {
    for (const [owner, place] of this.owners) {
      if (this.isOwner(owner) !== (place !== null)) return false;
      if (place === null) continue;
      if (this.world.has(owner, Collider2D)) return false;
      if (this.world.has(bodyOf(this.world, owner), RigidBody2D)) return false;
      this.frames.of(owner, this.now);
      if (!isSamePlace(place, this.now)) return false;
    }
    return true;
  }

  /** Null for an owner that is gone. */
  private placeOf(owner: EntityId): Frame2D | null {
    const { world } = this;
    if (!this.isOwner(owner)) return null;
    if (world.has(owner, Collider2D)) {
      throw new Error(
        `[physics2d] entity ${owner} owns static ground, so it cannot have a Collider2D; put that on a child entity`,
      );
    }
    if (world.has(bodyOf(world, owner), RigidBody2D)) {
      throw new Error(
        `[physics2d] entity ${owner} owns static ground, so neither it nor a parent can have a RigidBody2D`,
      );
    }
    const place = frame();
    this.frames.of(owner, place);
    return place;
  }

  /** Writes into the state what `refresh` found. Once per step, in the `physics` phase. */
  commit(): void {
    this.refresh();
    if (!this.needsCommit) return;
    const { chunks, table } = this;
    let k = 0;
    table.filter((row) => {
      const chunk = chunks[k];
      // Not there if its owner is gone.
      if (!chunk || !table.has(row, chunk)) return false;
      k++;
      table.commit(row, chunk.hash);
      return true;
    });
    this.needsCommit = false;
  }

  /** Collects indices of solid chunks overlapping the swept box and returns how many (`nearChunk(k)`). After `refresh`. */
  nearChunks(
    minX: number,
    minY: number,
    maxX: number,
    maxY: number,
    dx: number,
    dy: number,
  ): number {
    const { boxes, grid } = this;
    if (this.isGridOld) {
      this.solid = this.chunks.filter((chunk) => chunk.shapes.length > 0);
      boxes.set(this.solid);
      grid.build(this.solid.length, 0);
      this.isGridOld = false;
    }
    const total = this.solid.length;
    if (total === 0) return 0;
    const sweepMinX = minX + (dx < 0 ? dx : 0);
    const sweepMaxX = maxX + (dx > 0 ? dx : 0);
    const sweepMinY = minY + (dy < 0 ? dy : 0);
    const sweepMaxY = maxY + (dy > 0 ? dy : 0);
    if (total === 1) {
      const b = this.solid[0]!.bounds;
      return b.minX <= sweepMaxX &&
        b.maxX >= sweepMinX &&
        b.minY <= sweepMaxY &&
        b.maxY >= sweepMinY
        ? 1
        : 0;
    }
    grid.collect(minX, minY, maxX, maxY, dx, dy);
    const n = grid.foundCount;
    if (n === 0) return 0;
    const found = grid.found;
    let write = 0;
    for (let k = 0; k < n; k++) {
      const i = found[k]!;
      if (boxes.minX[i]! > sweepMaxX || boxes.maxX[i]! < sweepMinX) continue;
      if (boxes.minY[i]! > sweepMaxY || boxes.maxY[i]! < sweepMinY) continue;
      found[write++] = i;
    }
    if (write > 1) sortFound(found, write);
    return write;
  }

  nearChunk(k: number): GroundChunk {
    return this.solid.length === 1 ? this.solid[0]! : this.solid[this.grid.found[k]!]!;
  }

  /** Visits the chunks that a box moving by (dx, dy) may meet, and some others, in order. After `refresh`. */
  eachNear(
    minX: number,
    minY: number,
    maxX: number,
    maxY: number,
    dx: number,
    dy: number,
    visit: (chunk: GroundChunk) => void,
  ): void {
    const count = this.nearChunks(minX, minY, maxX, maxY, dx, dy);
    for (let k = 0; k < count; k++) visit(this.nearChunk(k));
  }

  /**
   * What a collider overlaps, as far as sensors are concerned: solid ground if it is a sensor itself, else sensors of the
   * ground. Each tag of an owner once, at the shape that comes first. `e` counts entities in `colliders`, which must be
   * refreshed, as the ground.
   */
  sensed(colliders: Colliders, e: number): readonly GroundSensed[] {
    if (this.chunks.length === 0) return EMPTY_SENSED;
    let found: GroundSensed[] | null = null;
    const { firstHull, hulls } = colliders;
    const { c } = this;
    const slot = colliders.entitySlots[e]!;
    const isSensor = c.isSensor[slot] === 1;
    const layer = c.layer[slot]!;
    const mask = c.mask[slot]!;
    const side = isSensor ? 1 : -1;
    for (let i = firstHull[e]!; i < firstHull[e + 1]!; i++) {
      const minX = hulls.minX[i]!;
      const minY = hulls.minY[i]!;
      const maxX = hulls.maxX[i]!;
      const maxY = hulls.maxY[i]!;
      const chunkCount = this.nearChunks(minX, minY, maxX, maxY, 0, 0);
      for (let ck = 0; ck < chunkCount; ck++) {
        const chunk = this.nearChunk(ck);
        if (!isSensor && !chunk.hasSensors) continue;
        const { owner, shapes } = chunk;
        const { grid, hulls: own, shapeOf } = chunk.hulls;
        grid.collect(minX, minY, maxX, maxY, 0, 0);
        const n = grid.foundCount;
        if (n === 0) continue;
        const candidates = grid.found;
        let write = 0;
        for (let k = 0; k < n; k++) {
          const j = candidates[k]!;
          if (own.minX[j]! > maxX || own.maxX[j]! < minX) continue;
          if (own.minY[j]! > maxY || own.maxY[j]! < minY) continue;
          const shape = shapes[shapeOf[j]!]!;
          if (shape.isSensor === isSensor) continue;
          if ((shape.layer & mask) === 0 || (layer & shape.mask) === 0) continue;
          candidates[write++] = j;
        }
        if (write === 0) continue;
        if (write > 1) sortFound(candidates, write);
        const copy = own.capacity - 1;
        own.copy(copy, hulls, i);
        for (let k = 0; k < write; k++) {
          const j = candidates[k]!;
          const { tag } = shapes[shapeOf[j]!]!;
          if (found !== null && found.some((known) => known.owner === owner && known.tag === tag)) {
            continue;
          }
          if (!separateSurfaces(own, copy, j) || sep.distance > 0) continue;
          const between = hulls.radius[i]! - own.radius[j]!;
          (found ??= []).push({
            owner,
            tag,
            nx: side * sep.nx,
            ny: side * sep.ny,
            x: 0.5 * (sep.ax + sep.bx + sep.nx * between),
            y: 0.5 * (sep.ay + sep.by + sep.ny * between),
          });
        }
      }
    }
    return found ?? EMPTY_SENSED;
  }

  eachOutline(
    box: Rect,
    visit: (
      outline: readonly number[],
      closed: boolean,
      shape: StaticShape2D,
      owner: EntityId,
    ) => void,
    { layers }: { readonly layers?: number } = {},
  ): void {
    this.refresh();
    const { x, y } = box;
    const maxX = x + box.width;
    const maxY = y + box.height;
    this.eachNear(x, y, maxX, maxY, 0, 0, (chunk) => {
      const { hulls } = chunk.hulls;
      chunk.shapes.forEach((s, index) => {
        if (layers !== undefined && (s.layer & layers) === 0) return;
        const bounds = emptyBounds();
        for (let i = chunk.firstHull[index]!; i < chunk.firstHull[index + 1]!; i++) {
          bounds.minX = Math.min(bounds.minX, hulls.minX[i]!);
          bounds.minY = Math.min(bounds.minY, hulls.minY[i]!);
          bounds.maxX = Math.max(bounds.maxX, hulls.maxX[i]!);
          bounds.maxY = Math.max(bounds.maxY, hulls.maxY[i]!);
        }
        if (bounds.minX > maxX || bounds.maxX < x || bounds.minY > maxY || bounds.maxY < y) return;
        const { points, closed } = groundOutline(chunk, index);
        visit(points, closed, s.shape, chunk.owner);
      });
    });
  }
}

const isSamePlace = (a: Readonly<Frame2D>, b: Readonly<Frame2D>): boolean =>
  a.x === b.x && a.y === b.y && a.rotation === b.rotation;
