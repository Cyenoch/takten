import {
  Read,
  entitySlot,
  isNullEntity,
  type EntityId,
  type SlotIndex,
  type World,
} from "@takten/ecs";
import { Collider2D, RigidBody2D, ShapeKind } from "../components";
import { Frames, frame, type Frame2D } from "../hierarchy";
import { ChildOf, Transform2D } from "@takten/transform";
import { xxHash32Words } from "@takten/math";

import { Grid } from "./broadphase";
import { Hulls, partCount, type ShapeSource } from "./hulls";

/** Past this many moved hulls, rebuilding the grid is cheaper than testing them against every query. */
const MAX_LOOSE = 16;
const MAX_HULLS = 0xffff;
const VERTICES = Collider2D.schema.vertices.length;

/** Scratch of `printAt`: ten floats, four integers, then the vertices. */
const printWords = new Int32Array(24 + VERTICES);
const printFloats = new Float64Array(printWords.buffer, 0, 10);
const printVertices = new Float32Array(printWords.buffer, 96, VERTICES);
const printPlain = printWords.subarray(0, 24);

/**
 * World-space hulls and grid of every collider, in ascending slot order; a chain has one hull per edge. Purely derived:
 * `refresh` compares the components with what the hulls were built from, so the content is a function of the Arena and
 * survives `restore()` without a hook.
 */
export class Colliders {
  readonly hulls = new Hulls(64);
  readonly grid = new Grid(this.hulls);
  readonly frames: Frames;
  /** Hulls. */
  count = 0;
  /** Entity slot of each hull, and which edge of a chain it is, counting from 1; 0 for every other shape. */
  slots = new Uint16Array(64);
  parts = new Uint8Array(64);

  /** How close two bounds must be to become a contact pair. Set before `refreshAll`. */
  private pad = 0;
  private readonly world: World;
  private readonly query;
  private readonly t;
  private readonly c;
  private readonly source: ShapeSource;
  private readonly place = frame();

  /** Colliders, and per collider its slot and first hull. */
  entities = 0;
  entitySlots = new Uint16Array(64);
  firstHull = new Uint16Array(65);
  private prints = new Uint32Array(64);
  private layer = new Uint32Array(64);
  private mask = new Uint32Array(64);
  private isSensor = new Uint8Array(64);
  private oneWay = new Uint8Array(64);
  private friction = new Float64Array(64);
  private restitution = new Float64Array(64);
  /** What the hulls of a collider were built from; NaN in `x` if they are not valid. */
  private x = new Float64Array(64);
  private y = new Float64Array(64);
  private rotation = new Float64Array(64);
  private worldX = new Float64Array(64);
  private worldY = new Float64Array(64);
  private worldRotation = new Float64Array(64);
  /** 1 for a collider with a parent. */
  private nested = new Uint8Array(64);
  /** Colliders with a parent or with vertices, which need more than a comparison of columns. */
  private readonly special: number[] = [];
  private shape = new Uint8Array(64);
  private radius = new Float64Array(64);
  private halfWidth = new Float64Array(64);
  private halfHeight = new Float64Array(64);
  private offsetX = new Float64Array(64);
  private offsetY = new Float64Array(64);
  private vertexCount = new Uint8Array(64);
  private vertices = new Float32Array(64 * VERTICES);

  constructor(world: World) {
    this.world = world;
    this.frames = new Frames(world);
    this.query = world.query(Read(Transform2D), Read(Collider2D));
    this.t = world.readColumns(Transform2D);
    this.c = world.readColumns(Collider2D);
    this.source = {
      shape: 0,
      radius: 0,
      halfWidth: 0,
      halfHeight: 0,
      vertexCount: 0,
      vertices: this.c.vertices,
      base: 0,
      offsetX: 0,
      offsetY: 0,
    };
  }

  /** Index of the spare hull for a query's shape. Valid after `refresh`, until the next one. */
  get spare(): number {
    return this.hulls.capacity - 1;
  }

  entityOf(i: number): EntityId {
    return this.world.entityAtSlot(this.slots[i] as SlotIndex);
  }

  /** The shape fields of a slot's collider. The object is reused by the next call. */
  shapeAt(slot: number): ShapeSource {
    const { c, source } = this;
    source.shape = c.shape[slot]!;
    source.radius = c.radius[slot]!;
    source.halfWidth = c.halfWidth[slot]!;
    source.halfHeight = c.halfHeight[slot]!;
    source.vertexCount = c.vertexCount[slot]!;
    source.base = slot * VERTICES;
    source.offsetX = c.offsetX[slot]!;
    source.offsetY = c.offsetY[slot]!;
    return source;
  }

  /** Brings the hulls up to date for queries; a few moved ones stay outside the grid. */
  refresh(): void {
    if (this.updateHulls()) this.grid.build(this.count, this.pad);
  }

  /** Brings hulls and grid up to date for pair finding. */
  refreshAll(pad: number): void {
    const stale = this.updateHulls() || this.grid.looseCount > 0 || pad !== this.pad;
    this.pad = pad;
    if (stale) this.grid.build(this.count, pad);
  }

  /** Rebuilds the hulls whose components changed; returns whether the grid must be rebuilt. */
  private updateHulls(): boolean {
    const slots = this.query.slots();
    const n = slots.length;
    if (n !== this.entities) return this.rebuild(slots);
    if (this.allSame(slots)) return this.grid.looseCount > MAX_LOOSE;
    const { c, firstHull, place, t } = this;
    let rebuildGrid = this.grid.looseCount > MAX_LOOSE;
    for (let e = 0; e < n; e++) {
      const slot = slots[e]!;
      if (slot !== this.entitySlots[e]) return this.rebuild(slots);
      const parent = this.hasParent(slot);
      if (parent !== this.nested[e]) return this.rebuild(slots);
      if (
        this.x[e] === t.x[slot] &&
        this.y[e] === t.y[slot] &&
        this.rotation[e] === t.rotation[slot] &&
        this.shape[e] === c.shape[slot] &&
        this.radius[e] === c.radius[slot] &&
        this.halfWidth[e] === c.halfWidth[slot] &&
        this.halfHeight[e] === c.halfHeight[slot] &&
        this.offsetX[e] === c.offsetX[slot] &&
        this.offsetY[e] === c.offsetY[slot] &&
        (parent === 0 || this.samePlace(e, slot)) &&
        (this.shape[e]! < ShapeKind.Polygon || this.sameVertices(e, slot))
      ) {
        continue;
      }
      const first = firstHull[e]!;
      const end = firstHull[e + 1]!;
      const parts = partCount(c.shape[slot]!, c.vertexCount[slot]!);
      const special = this.shape[e]! >= ShapeKind.Polygon !== c.shape[slot]! >= ShapeKind.Polygon;
      if (parts !== end - first || special) return this.rebuild(slots);
      this.frames.of(this.world.entityAtSlot(slot as SlotIndex), place);
      this.buildHulls(e, slot);
      if (rebuildGrid) continue;
      for (let i = first; i < end; i++) this.grid.markLoose(i);
      rebuildGrid = this.grid.looseCount > MAX_LOOSE;
    }
    return rebuildGrid;
  }

  /**
   * Whether nothing changed since the hulls were built. One pass per column: this runs on every query outside of a
   * batch, and the ECS does not record which components were written.
   */
  private allSame(slots: Uint16Array): boolean {
    const { c, nested, special, t } = this;
    const n = slots.length;
    for (let e = 0; e < n; e++) if (slots[e] !== this.entitySlots[e]) return false;
    if (
      !sameColumn(this.x, t.x, slots) ||
      !sameColumn(this.y, t.y, slots) ||
      !sameColumn(this.rotation, t.rotation, slots) ||
      !sameColumn(this.radius, c.radius, slots) ||
      !sameColumn(this.halfWidth, c.halfWidth, slots) ||
      !sameColumn(this.halfHeight, c.halfHeight, slots) ||
      !sameColumn(this.offsetX, c.offsetX, slots) ||
      !sameColumn(this.offsetY, c.offsetY, slots)
    ) {
      return false;
    }
    for (let e = 0; e < n; e++) {
      const slot = slots[e]!;
      if (this.shape[e] !== c.shape[slot] || this.hasParent(slot) !== nested[e]) return false;
    }
    for (let k = 0; k < special.length; k++) {
      const e = special[k]!;
      const slot = slots[e]!;
      if (nested[e] === 1 && !this.samePlace(e, slot)) return false;
      if (this.shape[e]! >= ShapeKind.Polygon && !this.sameVertices(e, slot)) return false;
    }
    return true;
  }

  private hasParent(slot: number): number {
    const { world } = this;
    return isNullEntity(world.getTarget(world.entityAtSlot(slot as SlotIndex), ChildOf)) ? 0 : 1;
  }

  /** Whether a collider with a parent is still at the same place in the world. */
  private samePlace(e: number, slot: number): boolean {
    const { place } = this;
    this.frames.of(this.world.entityAtSlot(slot as SlotIndex), place);
    return (
      this.worldX[e] === place.x &&
      this.worldY[e] === place.y &&
      this.worldRotation[e] === place.rotation
    );
  }

  private sameVertices(e: number, slot: number): boolean {
    const { c, vertices } = this;
    const n = c.vertexCount[slot]!;
    if (this.vertexCount[e] !== n) return false;
    const from = slot * VERTICES;
    const to = e * VERTICES;
    for (let k = 0; k < VERTICES; k++) {
      if (vertices[to + k] !== c.vertices[from + k]) return false;
    }
    return true;
  }

  /** Hash of everything about collider `e` that matters to what touches it, never 0. Valid after `refreshAll`. */
  printOf(e: number): number {
    const { c } = this;
    const slot = this.entitySlots[e]!;
    if (
      this.prints[e] !== 0 &&
      this.layer[e] === c.layer[slot] &&
      this.mask[e] === c.mask[slot] &&
      this.isSensor[e] === c.isSensor[slot] &&
      this.oneWay[e] === c.oneWay[slot] &&
      this.friction[e] === c.friction[slot] &&
      this.restitution[e] === c.restitution[slot]
    ) {
      return this.prints[e]!;
    }
    this.layer[e] = c.layer[slot]!;
    this.mask[e] = c.mask[slot]!;
    this.isSensor[e] = c.isSensor[slot]!;
    this.oneWay[e] = c.oneWay[slot]!;
    this.friction[e] = c.friction[slot]!;
    this.restitution[e] = c.restitution[slot]!;
    const print = this.printAt(slot, this.worldX[e]!, this.worldY[e]!, this.worldRotation[e]!);
    this.prints[e] = print;
    return print;
  }

  /** What `printOf` will return for the collider in `slot` once the hulls are up to date again. */
  nextPrint(slot: number): number {
    const { place } = this;
    this.frames.of(this.world.entityAtSlot(slot as SlotIndex), place);
    return this.printAt(slot, place.x, place.y, place.rotation);
  }

  private printAt(slot: number, x: number, y: number, rotation: number): number {
    const { c } = this;
    const f = printFloats;
    const hasVertices = c.shape[slot]! >= ShapeKind.Polygon;
    f[0] = x;
    f[1] = y;
    f[2] = rotation;
    f[3] = c.radius[slot]!;
    f[4] = c.halfWidth[slot]!;
    f[5] = c.halfHeight[slot]!;
    f[6] = c.offsetX[slot]!;
    f[7] = c.offsetY[slot]!;
    f[8] = c.friction[slot]!;
    f[9] = c.restitution[slot]!;
    const w = printWords;
    w[20] = c.layer[slot]!;
    w[21] = c.mask[slot]!;
    w[22] = c.isSensor[slot]! | (c.oneWay[slot]! << 1);
    w[23] = c.shape[slot]! | (c.vertexCount[slot]! << 8);
    if (!hasVertices) return xxHash32Words(printPlain) || 1;
    for (let k = 0; k < VERTICES; k++) printVertices[k] = c.vertices[slot * VERTICES + k]!;
    return xxHash32Words(w) || 1;
  }

  private rebuild(slots: Uint16Array): true {
    const { c, place } = this;
    const n = slots.length;
    this.reserveEntities(n);
    let hulls = 0;
    for (let e = 0; e < n; e++) {
      const slot = slots[e]!;
      this.entitySlots[e] = slot;
      this.firstHull[e] = hulls;
      hulls += partCount(c.shape[slot]!, c.vertexCount[slot]!);
      if (hulls > MAX_HULLS) {
        throw new Error(
          `[physics2d] more than ${MAX_HULLS} shapes; every edge of a chain counts as one`,
        );
      }
    }
    this.firstHull[n] = hulls;
    // One hull is spare: queries put their own shape there.
    if (hulls >= this.hulls.capacity) {
      const capacity = hulls * 2;
      this.hulls.reserve(capacity);
      this.slots = new Uint16Array(capacity);
      this.parts = new Uint8Array(capacity);
    }
    // Set first: if a collider below is invalid, the next call must not trust the half-built rest.
    this.entities = -1;
    this.special.length = 0;
    for (let e = 0; e < n; e++) {
      const slot = slots[e]!;
      this.nested[e] = this.hasParent(slot);
      if (this.nested[e] === 1 || c.shape[slot]! >= ShapeKind.Polygon) this.special.push(e);
      this.frames.of(this.world.entityAtSlot(slot as SlotIndex), place);
      this.buildHulls(e, slot);
    }
    this.entities = n;
    this.count = hulls;
    return true;
  }

  /** Builds the hulls of a collider at `place`. */
  private buildHulls(e: number, slot: number): void {
    const { c, place, t } = this;
    // Until the hulls are valid, NaN makes the next comparison report them again.
    this.x[e] = NaN;
    this.prints[e] = 0;
    const first = this.firstHull[e]!;
    const owner = this.world.entityAtSlot(slot as SlotIndex);
    const source = this.shapeAt(slot);
    const isChain = source.shape >= ShapeKind.Chain;
    for (let i = first; i < this.firstHull[e + 1]!; i++) {
      this.slots[i] = slot;
      this.parts[i] = isChain ? i - first + 1 : 0;
      this.hulls.set(i, source, place.x, place.y, place.rotation, owner, i - first);
    }
    this.x[e] = t.x[slot]!;
    this.y[e] = t.y[slot]!;
    this.rotation[e] = t.rotation[slot]!;
    this.worldX[e] = place.x;
    this.worldY[e] = place.y;
    this.worldRotation[e] = place.rotation;
    this.shape[e] = c.shape[slot]!;
    this.radius[e] = c.radius[slot]!;
    this.halfWidth[e] = c.halfWidth[slot]!;
    this.halfHeight[e] = c.halfHeight[slot]!;
    this.offsetX[e] = c.offsetX[slot]!;
    this.offsetY[e] = c.offsetY[slot]!;
    this.vertexCount[e] = c.vertexCount[slot]!;
    if (c.shape[slot]! < ShapeKind.Polygon) return;
    const from = slot * VERTICES;
    this.vertices.set(c.vertices.subarray(from, from + VERTICES), e * VERTICES);
  }

  private reserveEntities(n: number): void {
    if (n <= this.entitySlots.length) return;
    const size = n * 2;
    const f = () => new Float64Array(size);
    this.entitySlots = new Uint16Array(size);
    this.firstHull = new Uint16Array(size + 1);
    this.x = f();
    this.y = f();
    this.rotation = f();
    this.worldX = f();
    this.worldY = f();
    this.worldRotation = f();
    this.nested = new Uint8Array(size);
    this.shape = new Uint8Array(size);
    this.radius = f();
    this.halfWidth = f();
    this.halfHeight = f();
    this.offsetX = f();
    this.offsetY = f();
    this.vertexCount = new Uint8Array(size);
    this.prints = new Uint32Array(size);
    this.layer = new Uint32Array(size);
    this.mask = new Uint32Array(size);
    this.isSensor = new Uint8Array(size);
    this.oneWay = new Uint8Array(size);
    this.friction = f();
    this.restitution = f();
    this.vertices = new Float32Array(size * VERTICES);
  }
}

function sameColumn(built: Float64Array, column: Float64Array, slots: Uint16Array): boolean {
  for (let e = 0; e < slots.length; e++) if (built[e] !== column[slots[e]!]) return false;
  return true;
}

/** Visits the solid colliders of a body with their place relative to it, its own one first. */
export class BodyShapes {
  private readonly world: World;
  private readonly frames: Frames;
  private readonly isSensor;

  constructor(world: World, frames: Frames) {
    this.world = world;
    this.frames = frames;
    this.isSensor = world.readColumns(Collider2D).isSensor;
  }

  /** `withOwnSensor`: also the entity's own collider if that is a sensor. */
  each(
    body: EntityId,
    withOwnSensor: boolean,
    visit: (slot: number, x: number, y: number, rotation: number) => void,
  ): void {
    const slot = entitySlot(body);
    if (this.world.has(body, Collider2D) && (withOwnSensor || this.isSensor[slot] === 0)) {
      visit(slot, 0, 0, 0);
    }
    const at = frame();
    this.frames.relative(body, body, at);
    this.eachChild(body, at, visit);
  }

  private eachChild(
    parent: EntityId,
    at: Readonly<Frame2D>,
    visit: (slot: number, x: number, y: number, rotation: number) => void,
  ): void {
    this.world.eachSource(parent, ChildOf, (child) => {
      if (!this.world.has(child, Transform2D) || this.world.has(child, RigidBody2D)) return;
      const slot = entitySlot(child);
      const own = { ...at };
      this.frames.enter(own, slot);
      if (this.world.has(child, Collider2D) && this.isSensor[slot] === 0) {
        visit(slot, own.x, own.y, own.rotation);
      }
      this.eachChild(child, own, visit);
    });
  }
}
