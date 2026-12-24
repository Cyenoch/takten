import { With, entitySlot, type EntityId, type SlotIndex, type World } from "@takten/ecs";
import { detCos, detSin } from "@takten/math";
import {
  Area2D,
  BodyType,
  Collider2D,
  RigidBody2D,
  SensorEnter2D,
  SensorExit2D,
  areaEffect,
  frame,
} from "@takten/physics2d";
import {
  sep,
  separateSurfaces,
  sortFound,
  type BodyMass,
  type Colliders,
  type StaticGround,
} from "@takten/physics2d/queries";

import type { BodyField, BodySync } from "./bodySync";
import type { ColliderSync } from "./colliderSync";
import type { JointSync } from "./jointSync";
import type { Native } from "./native";

/** Sensor, other, the tag of the sensor | that of the other << 8, the bodies of both, then as floats normal and point. */
const PAIR_WORDS = 9;
const EMPTY_U32 = new Uint32Array(0);

/**
 * What overlaps the sensors, at the places from before the step, and what areas make of it. The pairs are compared with
 * those of the last step, which are part of the state.
 */
export class Sensors {
  private readonly areaQuery;
  private readonly c;
  private readonly b;
  private readonly place = frame();
  /** By slots of sensor and other, `PAIR_WORDS` each. */
  private words = new Uint32Array(64 * PAIR_WORDS);
  private floats = new Float32Array(this.words.buffer);
  private count = 0;
  private isSorted = true;
  private readonly fields = new Map<number, BodyField>();
  private readonly sortOrder: number[] = [];
  private sortScratch = new Uint32Array(64 * PAIR_WORDS);
  private prevWords = new Uint32Array(0);
  private prevFloats = new Float32Array(0);

  constructor(
    private readonly world: World,
    private readonly colliders: Colliders,
    private readonly ground: StaticGround,
    private readonly masses: BodyMass,
    private readonly colliderSync: ColliderSync,
    private readonly bodySync: BodySync,
    private readonly jointSync: JointSync,
  ) {
    this.areaQuery = world.query(With(Area2D));
    this.c = world.readColumns(Collider2D);
    this.b = world.readColumns(RigidBody2D);
  }

  get hasFields(): boolean {
    return this.fields.size > 0;
  }

  /** After bodies and joints were gathered. */
  gather(): void {
    this.count = 0;
    this.isSorted = true;
    this.fields.clear();
    const { c, colliders, colliderSync, ground } = this;
    const slots = colliderSync.slots;
    const hasGroundSensors = ground.hasSensors;
    const hasGround = ground.chunks.length > 0;
    let refreshed = false;
    let e = 0;
    for (let idx = 0; idx < slots.length; idx++) {
      const slot = slots[idx]!;
      const isSensor = c.isSensor[slot] === 1;
      const moves = this.moves(slot);
      if (!isSensor && !(hasGroundSensors && moves)) continue;
      if (!refreshed) {
        colliders.refresh();
        refreshed = true;
      }
      while (colliders.entitySlots[e] !== slot) e++;
      const first = colliders.firstHull[e]!;
      const end = colliders.firstHull[e + 1]!;
      if (isSensor) this.findOverlaps(slot, first, end);
      if (hasGround && moves) this.findGround(slot, e);
    }
    if (!this.isSorted) this.sort();
    if (this.areaQuery.count() > 0) this.findFields();
  }

  private moves(collider: number): boolean {
    return this.bodySync.kinds[this.colliderSync.owner[collider]!]! > 1;
  }

  private findOverlaps(sensor: number, first: number, end: number): void {
    const { colliderSync, world } = this;
    const { hulls, grid, slots } = this.colliders;
    const start = this.count;
    const entity = world.entityAtSlot(sensor as SlotIndex);
    const body = world.entityAtSlot(colliderSync.owner[sensor] as SlotIndex);
    const found = grid.found;
    for (let i = first; i < end; i++) {
      const minX = hulls.minX[i]!;
      const minY = hulls.minY[i]!;
      const maxX = hulls.maxX[i]!;
      const maxY = hulls.maxY[i]!;
      grid.collect(minX, minY, maxX, maxY, 0, 0);
      const n = grid.foundCount;
      if (n === 0) continue;
      let write = 0;
      const isSensorCol = this.c.isSensor;
      for (let k = 0; k < n; k++) {
        const j = found[k]!;
        const otherSlot = slots[j]!;
        if (isSensorCol[otherSlot] === 1) continue;
        if (hulls.minX[j]! > maxX || hulls.maxX[j]! < minX) continue;
        if (hulls.minY[j]! > maxY || hulls.maxY[j]! < minY) continue;
        if (!this.canSense(sensor, otherSlot)) continue;
        found[write++] = j;
      }
      if (write === 0) continue;
      if (write > 1) sortFound(found, write);
      for (let k = 0; k < write; k++) {
        const j = found[k]!;
        const slot = slots[j]!;
        const other = world.entityAtSlot(slot as SlotIndex);
        if (this.isKnown(start, entity, other)) continue;
        if (!separateSurfaces(hulls, i, j) || sep.distance > 0) continue;
        const otherBody = world.entityAtSlot(colliderSync.owner[slot] as SlotIndex);
        const between = hulls.radius[i]! - hulls.radius[j]!;
        const x = 0.5 * (sep.ax + sep.bx + sep.nx * between);
        const y = 0.5 * (sep.ay + sep.by + sep.ny * between);
        this.add(entity, other, 0, body, otherBody, sep.nx, sep.ny, x, y);
      }
    }
    // A chain finds the others edge by edge.
    if (end - first > 1) this.isSorted = false;
  }

  /** Solid ground for a sensor, else sensors of the ground. `e`: as `Colliders` counts it. */
  private findGround(slot: number, e: number): void {
    const { colliderSync, colliders, ground, world } = this;
    const isSensor = this.c.isSensor[slot] === 1;
    const entity = world.entityAtSlot(slot as SlotIndex);
    const body = world.entityAtSlot(colliderSync.owner[slot] as SlotIndex);
    for (const { owner, tag, nx, ny, x, y } of ground.sensed(colliders, e)) {
      if (isSensor) this.add(entity, owner, tag << 8, body, owner, nx, ny, x, y);
      else this.add(owner, entity, tag, owner, body, nx, ny, x, y);
      this.isSorted = false;
    }
  }

  private canSense(sensor: number, other: number): boolean {
    const { c, colliderSync, bodySync } = this;
    if (c.isSensor[other] === 1) return false;
    if ((c.layer[other]! & c.mask[sensor]!) === 0 || (c.layer[sensor]! & c.mask[other]!) === 0) {
      return false;
    }
    const a = colliderSync.owner[sensor]!;
    const b = colliderSync.owner[other]!;
    const moves = bodySync.kinds[a]! > 1 || bodySync.kinds[b]! > 1;
    return a !== b && moves && !this.jointSync.keepsApart(a, b);
  }

  /** Whether another edge of the same chain is already there. */
  private isKnown(start: number, sensor: EntityId, other: EntityId): boolean {
    const { words } = this;
    for (let at = (this.count - 1) * PAIR_WORDS; at >= start * PAIR_WORDS; at -= PAIR_WORDS) {
      if (words[at] === sensor && words[at + 1] === other) return true;
    }
    return false;
  }

  /** The normal is from the sensor. */
  private add(
    sensor: EntityId,
    other: EntityId,
    tags: number,
    sensorBody: EntityId,
    otherBody: EntityId,
    nx: number,
    ny: number,
    x: number,
    y: number,
  ): void {
    const at = this.count++ * PAIR_WORDS;
    if (at + PAIR_WORDS > this.words.length) {
      const grown = new Uint32Array(this.words.length * 2);
      grown.set(this.words);
      this.words = grown;
      this.floats = new Float32Array(grown.buffer);
    }
    this.words[at] = sensor;
    this.words[at + 1] = other;
    this.words[at + 2] = tags;
    this.words[at + 3] = sensorBody;
    this.words[at + 4] = otherBody;
    this.floats[at + 5] = nx;
    this.floats[at + 6] = ny;
    this.floats[at + 7] = x;
    this.floats[at + 8] = y;
  }

  private sort(): void {
    const { count, sortOrder, words } = this;
    const total = count * PAIR_WORDS;
    if (this.sortScratch.length < total) {
      this.sortScratch = new Uint32Array(this.words.length);
    }
    sortOrder.length = count;
    for (let k = 0; k < count; k++) sortOrder[k] = k;
    sortOrder.sort((a, b) => compare(words, a * PAIR_WORDS, words, b * PAIR_WORDS));
    const scratch = this.sortScratch;
    for (let k = 0; k < count; k++) {
      const from = sortOrder[k]! * PAIR_WORDS;
      const to = k * PAIR_WORDS;
      for (let w = 0; w < PAIR_WORDS; w++) scratch[to + w] = words[from + w]!;
    }
    words.set(scratch.subarray(0, total));
    this.isSorted = true;
  }

  private findFields(): void {
    const { b, bodySync, colliders, masses, place, words, world } = this;
    const areas = new Map<number, Set<EntityId>>();
    for (let k = 0; k < this.count; k++) {
      const at = k * PAIR_WORDS;
      const sensor = words[at] as EntityId;
      const body = entitySlot(words[at + 4] as EntityId);
      if (bodySync.kinds[body] !== BodyType.Dynamic + 1 || !world.has(sensor, Area2D)) continue;
      const known = areas.get(body);
      if (known) known.add(sensor);
      else areas.set(body, new Set([sensor]));
    }
    for (const [slot, inside] of areas) {
      masses.of(slot);
      colliders.frames.of(world.entityAtSlot(slot as SlotIndex), place);
      const cos = detCos(place.rotation);
      const sin = detSin(place.rotation);
      const x = place.x + cos * masses.cx - sin * masses.cy;
      const y = place.y + sin * masses.cx + cos * masses.cy;
      const effect = areaEffect(world, colliders.frames, [...inside], x, y);
      const scale = b.gravityScale[slot]!;
      this.fields.set(slot, {
        // Of the world's gravity; areas bring their own.
        gravityScale: 0,
        linearDamping: b.linearDamping[slot]! + effect.linearDamping,
        angularDamping: b.angularDamping[slot]! + effect.angularDamping,
        ax: effect.gravityX * scale,
        ay: effect.gravityY * scale,
      });
    }
  }

  readonly fieldOf = (slot: number): BodyField | null => this.fields.get(slot) ?? null;

  /** Puts the pairs into the state and returns those of the last step. */
  exchange(native: Native): Uint32Array {
    const { call } = native;
    const prevCount = call.pair_words();
    let before: Uint32Array;
    if (prevCount === 0) {
      before = EMPTY_U32;
    } else {
      const from = call.pairs_ptr() / 4;
      if (this.prevWords.length < prevCount) {
        this.prevWords = new Uint32Array(Math.max(prevCount, 64 * PAIR_WORDS));
        this.prevFloats = new Float32Array(this.prevWords.buffer);
      }
      this.prevWords.set(native.words.subarray(from, from + prevCount));
      before = this.prevWords.subarray(0, prevCount);
    }
    const size = this.count * PAIR_WORDS;
    const to = call.resize_pairs(size) / 4;
    if (size > 0) native.words.set(this.words.subarray(0, size), to);
    return before;
  }

  /** `before`: from `exchange`. Both are in the order of the slots. */
  emit(before: Uint32Array): void {
    const now = this.words.subarray(0, this.count * PAIR_WORDS);
    this.emitMissing(before, now, this.prevFloats, SensorExit2D);
    this.emitMissing(now, before, this.floats, SensorEnter2D);
  }

  /** An event for each pair in `pairs` that `others` does not have. */
  private emitMissing(
    pairs: Uint32Array,
    others: Uint32Array,
    floats: Float32Array,
    event: typeof SensorEnter2D | typeof SensorExit2D,
  ): void {
    let k = 0;
    for (let at = 0; at < pairs.length; at += PAIR_WORDS) {
      while (k < others.length && compare(others, k, pairs, at) < 0) k += PAIR_WORDS;
      if (k < others.length && compare(others, k, pairs, at) === 0) continue;
      const ev = this.world.events.alloc(event);
      ev.sensor = pairs[at] as EntityId;
      ev.other = pairs[at + 1] as EntityId;
      ev.sensorTag = pairs[at + 2]! & 0xff;
      ev.otherTag = pairs[at + 2]! >> 8;
      ev.sensorBody = pairs[at + 3] as EntityId;
      ev.otherBody = pairs[at + 4] as EntityId;
      ev.nx = floats[at + 5]!;
      ev.ny = floats[at + 6]!;
      ev.x = floats[at + 7]!;
      ev.y = floats[at + 8]!;
    }
  }
}

/** Of the pairs at `i` of `p` and at `k` of `q`: by the slots, then by the entities that had them one after another, then by the tags. */
function compare(p: Uint32Array, i: number, q: Uint32Array, k: number): number {
  const a0 = p[i] as EntityId;
  const b0 = q[k] as EntityId;
  if (a0 !== b0) return entitySlot(a0) - entitySlot(b0) || a0 - b0;
  const a1 = p[i + 1] as EntityId;
  const b1 = q[k + 1] as EntityId;
  if (a1 !== b1) return entitySlot(a1) - entitySlot(b1) || a1 - b1;
  return p[i + 2]! - q[k + 2]!;
}
