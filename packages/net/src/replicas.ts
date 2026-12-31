import { EcsError, type EntityId, type World } from "@takten/ecs";
import { angleDelta } from "@takten/math";

import { MalformedMessage, type ByteReader, ByteWriter } from "./bytes";
import type { Delivery, Told } from "./delivery";
import { Networked, type ReplicatedComponent } from "./replicationPlugin";
import type { HostProjection } from "./prediction";
import { requireWire, type PublicRecord } from "./predictionWire";
import type { Values } from "./schemaCodec";
import { sameBytes } from "./stream";
import { HOST } from "./transport";

/** Where news about a replica comes from, for playing it back in that machine's time. */
export interface Source {
  /** Milliseconds to add to our clock to get the sender's. */
  clockOffset: number | undefined;
  /** Milliseconds between its updates. */
  interval: number;
}

export type ProjectionKind = "initial" | "resync" | "delta";

interface Sample {
  readonly time: number;
  readonly values: Values;
  readonly continuing?: boolean;
}

export interface Replica {
  readonly id: number;
  readonly eid: EntityId;
  readonly kind: number;
  owner: number;
  dead: boolean;
  /**
   * Goes up when the owner changes; on the wire modulo 256. Then the host's state counts, also for the old and the new
   * owner, and what an owner wrote before is ignored.
   */
  headerVersion: number;
  /** Per component: goes up with every change. */
  readonly versions: number[];
  /** Per component: its newest bytes, undefined while the entity lacks it. */
  readonly data: (Uint8Array | undefined)[];
  /** Per component, on our clock: when it last changed, and since when it has been changing with every update. */
  readonly changedAt: number[];
  readonly movingSince: number[];
  /** Goes up with every jump, modulo 256, and the last value that came with each component. */
  jumps: number;
  readonly seenJumps: number[];
  /** Per component: what interpolation still needs, oldest first. Times are those of `source`. */
  readonly samples: Sample[][];
  source: Source | undefined;
}

interface Presence {
  readonly present: number;
  readonly jump: number;
}

export interface ProjectedRecord extends Presence {
  readonly id: number;
  readonly bytes: Uint8Array;
  readonly told: readonly Told[];
  readonly priority: number;
  readonly turn: number;
  readonly reset: boolean;
  readonly releaseOnly?: true;
}
const HEADER_SLOT = 15;
/** Told to a peer that has the entity and should no longer: it was destroyed, or is not visible to them any more. */
const GONE_SLOT = 14;
const GONE_VERSION = 1;
const keyOf = (id: number, slot: number) => id * 16 + slot;
const FLAG_HEADER = 1;
const FLAG_GONE = 2;
const MAX_SAMPLES = 64;
const RELEASE_BYTES = 10;
/** The releasing priority of each store in a split update. */
type RowPlan = "ready" | "blocked" | number[];
export type PendingTransfers = Map<number, readonly number[]>;

const onWire = ({ headerVersion }: Replica) => headerVersion & 0xff;

/** A packet: when it was sent, on the sender's clock, and when it came, on ours. */
export interface Arrival {
  readonly time: number;
  readonly now: number;
}

function clearSamples({ samples }: Replica): void {
  for (const each of samples) each.length = 0;
}

/** Refuses what a player may not do to a component of their own entity. `values` is undefined if they removed it. */
function checkClaim(
  { def, isValid, optional }: ReplicatedComponent,
  values: Values | undefined,
  hasIt: boolean,
): void {
  if (!optional && hasIt !== (values !== undefined)) {
    throw new MalformedMessage(`it ${hasIt ? "removed" : "added"} ${def.name}`);
  }
  if (values && isValid && !isValid(values)) {
    throw new MalformedMessage(`an impossible ${def.name}`);
  }
}

function forgetSlots(delivery: Delivery, id: number): void {
  for (let slot = 0; slot <= HEADER_SLOT; slot++) delivery.forget(keyOf(id, slot));
}

/** Sparse rows held by one recipient after its accepted, ordered snapshots. */
export class SparseView {
  private readonly holders = new Map<number, Presence>();
  private readonly writer = new ByteWriter();
  private readonly limits: number[];
  private readonly mask: number;
  private free: number[];
  private waiting: PendingTransfers | undefined;

  constructor(components: readonly ReplicatedComponent[]) {
    this.limits = components.map(({ def }) => (def.storage === "sparse" ? def.capacity : 0));
    this.mask = this.limits.reduce((mask, n, slot) => (n ? mask | (1 << slot) : mask), 0);
    this.free = this.limits.slice();
  }

  /** Carry a split only while its actor still has a visible, pending change. */
  resumeTransfers() {
    if (!this.waiting?.size) return undefined;
    return { previous: this.waiting, visible: new Map<number, readonly number[]>() };
  }

  private adjustFree(
    free: number[],
    { id, present }: ProjectedRecord,
    before = this.holders.get(id)?.present ?? 0,
  ) {
    const changed = (before ^ present) & this.mask;
    if (!changed) return;
    for (let i = 0; i < free.length; i++) {
      if (changed & (1 << i)) free[i]! += before & (1 << i) ? 1 : -1;
    }
  }

  /** The receiver releases all absent slots before it installs any additions. */
  fits(records: readonly ProjectedRecord[]) {
    const free = this.free.slice();
    for (const record of records) this.adjustFree(free, record);
    return free.every((n) => n >= 0);
  }

  private release(record: ProjectedRecord, removed: number): ProjectedRecord {
    // Keep the jump, other components and the actor's turn pending.
    const { id } = record;
    const old = this.holders.get(id)!;
    const present = old.present & ~removed;
    const w = this.writer.reset().u32(id).u8(0).u16(removed).u16(present).u8(old.jump);
    return {
      ...record,
      present,
      jump: old.jump,
      bytes: w.bytes().slice(),
      told: record.told.filter(({ key }) => removed & (1 << (key - keyOf(id, 0)))),
      releaseOnly: true,
    };
  }

  /** Index only the holders that this recipient can see releasing a row. */
  private releaseSources(records: readonly ProjectedRecord[]) {
    const sources: Map<ProjectedRecord, number>[] = [];
    for (const record of records) {
      if (record.reset) continue;
      const removed = (this.holders.get(record.id)?.present ?? 0) & ~record.present & this.mask;
      if (!removed) continue;
      for (let i = 0; i < this.free.length; i++)
        if (removed & (1 << i)) (sources[i] ??= new Map()).set(record, removed);
    }
    return sources;
  }

  /** Only a split transfer needs another packing pass over the projected candidates. */
  reserveRows(records: readonly ProjectedRecord[], waiting: PendingTransfers) {
    const free = this.free.slice();
    const sources = this.releaseSources(records);
    const reserved = new Set<ProjectedRecord>();

    // Try alternative holders when overlapping releases do not fit. Each step
    // removes a slot from a mask of at most 14 bits. Remember failed budgets
    // for this request so equivalent combinations are only tried once.
    let failed: Map<number, number> | undefined;
    const cover = (priority: number, needed: number, room: number): boolean => {
      const candidates = sources[31 - Math.clz32(needed)];
      if (!candidates || room < 1 || (failed?.get(needed) ?? 0) >= room) return false;
      for (const [holder, removed] of candidates) {
        if (holder.priority !== priority) break;
        const rest = needed & ~removed;
        if (rest && !cover(priority, rest, room - 1)) continue;
        // Commit only a complete plan. Each holder keeps its packet position.
        reserved.add(holder);
        for (let i = 0; i < free.length; i++) {
          if (!(removed & (1 << i))) continue;
          sources[i]!.delete(holder);
          free[i]!++;
        }
        return true;
      }
      (failed ??= new Map()).set(needed, room);
      return false;
    };

    const deferFrom = free.map(() => Infinity);
    const plan = (
      record: ProjectedRecord,
      transfer: number,
      room: number,
      promised: boolean,
    ): RowPlan => {
      const { priority } = record;
      const added = transfer & record.present;
      if (!added) return "ready";
      let needed = 0;
      for (let i = 0; i < free.length; i++) {
        if (!(added & (1 << i))) continue;
        // Another release can supply an extra row without spending the reserved one.
        const keep = priority >= deferFrom[i]! ? 1 : 0;
        if (free[i]! < keep) return "blocked";
        if (free[i] === keep) needed |= 1 << i;
      }
      if (!needed) return "ready";
      failed?.clear();
      if (cover(priority, needed, room)) return "ready";

      // A split needs a visible release for every missing row. A lower-priority
      // holder still waits for its own turn, even in a multi-store exchange.
      const rows: number[] = [];
      const prior = waiting.get(record.id);
      let extendsChain = false;
      let samePrioritySlot = 0;
      let weakest = 0;
      for (let i = 0; i < free.length; i++) {
        if (!(needed & (1 << i))) continue;
        const holder = sources[i]?.keys().next().value;
        if (!holder) return "blocked";
        rows[i] = holder.priority;
        if (prior && !prior[i]) extendsChain = true;
        weakest = Math.max(weakest, holder.priority);
        if (!samePrioritySlot && holder.priority === priority) samePrioritySlot = 1 << i;
      }
      if (samePrioritySlot && !promised) cover(priority, samePrioritySlot, 1);
      // Keep released rows across a rotation of distinct stores. If the same
      // dependency stalls again, abandoned stores are available to others.
      for (let i = 0; i < free.length; i++) {
        if (transfer & (1 << i)) rows[i] ??= weakest;
        if (extendsChain && prior?.[i]) rows[i] = Math.min(rows[i] ?? Infinity, prior[i]!);
      }
      return rows;
    };

    return (record: ProjectedRecord, available: number, groupBytes: number, slots: number) => {
      const promised = reserved.delete(record);
      const old = this.holders.get(record.id)?.present ?? 0;
      const transfer = (old ^ record.present) & this.mask;
      const removed = transfer & old;
      if (removed && !promised && !record.reset) {
        for (let i = 0; i < free.length; i++) if (removed & (1 << i)) sources[i]!.delete(record);
      }
      // Only a single record can use the larger first-record allowance.
      // A split may reserve another holder before we try a release alone.
      const fits = (bytes: number) =>
        slots > reserved.size &&
        bytes <= (reserved.size ? groupBytes - reserved.size * RELEASE_BYTES : available);
      let release: RowPlan = "blocked";
      if (fits(record.bytes.length)) {
        const room = Math.min(
          slots - reserved.size - 1,
          Math.floor((groupBytes - record.bytes.length) / RELEASE_BYTES) - reserved.size,
        );
        release = plan(record, transfer, room, promised);
        if (release === "ready") {
          // A promised release is already included in the free row counts.
          this.adjustFree(free, record, promised ? old & ~removed : old);
          return record;
        }
        if (release === "blocked") waiting.delete(record.id);
        else {
          waiting.set(record.id, release);
          for (let i = 0; i < free.length; i++) {
            if (release[i]) deferFrom[i] = Math.min(deferFrom[i]!, release[i]!);
          }
        }
      }

      if (!removed || !fits(RELEASE_BYTES)) return;
      if (promised && release === "blocked") {
        const rows: number[] = [];
        for (let i = 0; i < free.length; i++) {
          if (removed & (1 << i)) rows[i] = record.priority;
        }
        waiting.set(record.id, rows);
      }
      const removal = this.release(record, removed);
      if (!promised) this.adjustFree(free, removal);
      return removal;
    };
  }

  accept(records: readonly ProjectedRecord[], reset: boolean, waiting?: PendingTransfers) {
    if (reset) {
      this.holders.clear();
      this.free = this.limits.slice();
    }
    for (const record of records) {
      const { id, present, jump } = record;
      if (waiting && !record.releaseOnly) waiting.delete(id);
      const previous = this.holders.get(id);
      if (!previous && !(present & this.mask)) continue;
      if (previous?.present === present && previous.jump === jump) continue;
      this.adjustFree(this.free, record, previous?.present ?? 0);
      if (present & this.mask) this.holders.set(id, { present, jump });
      else this.holders.delete(id);
    }
    this.waiting = waiting;
  }
}

/** The shared entities of one World, and their bytes on the wire. */
export class Replicas {
  readonly byId = new Map<number, Replica>();
  private readonly byEntity = new Map<EntityId, Replica>();
  private readonly recordBytes: number;
  private projectionWriter?: ByteWriter;
  private scannedAt = 0;
  private readonly readers: readonly (((eid: EntityId) => Values) | undefined)[];

  constructor(
    private readonly world: World,
    private readonly components: readonly ReplicatedComponent[],
  ) {
    this.readers = components.map((c) => c.bindColumns?.(world));
    this.recordBytes = 13 + components.reduce((sum, c) => sum + 2 + c.codec.byteLength, 0);
  }

  of(eid: EntityId): Replica | undefined {
    return this.byEntity.get(eid);
  }

  add(id: number, eid: EntityId, owner: number, kind: number): Replica {
    this.world.add(eid, Networked, { id, owner, kind });
    const replica: Replica = {
      id,
      eid,
      kind,
      owner,
      dead: false,
      headerVersion: 0,
      versions: this.components.map(() => 0),
      data: this.components.map(() => undefined),
      changedAt: this.components.map(() => -Infinity),
      movingSince: this.components.map(() => 0),
      jumps: 0,
      seenJumps: this.components.map(() => 0),
      samples: this.components.map(() => []),
      source: undefined,
    };
    this.byId.set(id, replica);
    this.byEntity.set(eid, replica);
    return replica;
  }

  /** Whoever gets or loses an entity may have missed something or have written to it: they get everything again. */
  setOwner(replica: Replica, owner: number, concerned: Iterable<{ delivery: Delivery }>): void {
    replica.owner = owner;
    replica.headerVersion++;
    // The host goes on from where it shows it. Another player's entity keeps moving to where the old owner left it, until
    // news of the new owner comes.
    if (owner === HOST) clearSamples(replica);
    for (const { delivery } of concerned) {
      this.components.forEach((_, slot) => delivery.forget(keyOf(replica.id, slot)));
    }
  }

  /** Whether none of these peers has the entity any more. */
  isForgettable({ id }: Replica, peers: Iterable<{ delivery: Delivery }>): boolean {
    for (const { delivery } of peers) {
      if (delivery.knows(keyOf(id, HEADER_SLOT)) || this.isLeaving(id, delivery)) return false;
    }
    return true;
  }

  /** Whether the peer still has to be told that the entity is gone. */
  private isLeaving(id: number, delivery: Delivery): boolean {
    const key = keyOf(id, GONE_SLOT);
    if (delivery.has(key, GONE_VERSION)) delivery.forget(key);
    return delivery.knows(key);
  }

  delete(replica: Replica): void {
    this.byId.delete(replica.id);
    this.byEntity.delete(replica.eid);
  }

  /** Clears clock source references and interpolation samples tied to a detached peer. */
  detachSource(source: Source): void {
    for (const replica of this.byId.values()) {
      if (replica.source === source) {
        replica.source = undefined;
        clearSamples(replica);
      }
    }
  }

  /** Notes what changed on the entities that `player` decides about. */
  scan(player: number, now: number): void {
    for (const replica of this.byId.values()) {
      if (replica.owner === player && !replica.dead) this.capture(replica, now);
    }
    this.scannedAt = now;
  }

  capture(replica: Replica, now: number): void {
    const { world } = this;
    if (!world.isAlive(replica.eid)) return;
    this.components.forEach(({ def, codec }, i) => {
      const bytes = world.has(replica.eid, def)
        ? codec.encode(
            this.readers[i]?.(replica.eid) ?? world.get(replica.eid, def),
            `entity ${replica.eid}`,
          )
        : undefined;
      const known = replica.data[i];
      if (bytes === known || (bytes && known && sameBytes(bytes, known))) return;
      replica.data[i] = bytes;
      (replica.versions[i] as number)++;
      if ((replica.changedAt[i] as number) < this.scannedAt) {
        replica.movingSince[i] = this.scannedAt;
      }
      replica.changedAt[i] = now;
    });
  }

  /**
   * Writes what a peer does not know yet, up to `budget` bytes, beginning with the replica after `cursor`.
   * Returns the cursor for the next call.
   */
  write(
    w: ByteWriter,
    delivery: Delivery,
    told: Told[],
    removed: number[],
    introduced: number[],
    options: {
      /** The host (0) describes every entity, a client only its own and without header. */
      readonly self: number;
      readonly peerPlayer: number;
      readonly cursor: number;
      readonly budget: number;
      readonly now: number;
      readonly resendAfter: number;
      /** Whether the peer gets an entity of somebody else. `had`: it has the entity now. */
      readonly isVisible: ((eid: EntityId, had: boolean) => boolean) | undefined;
    },
  ): number {
    const { self, peerPlayer, cursor, budget, now, resendAfter, isVisible } = options;
    const isHost = self === HOST;
    const all = [...this.byId.values()];
    const limit = w.length + budget;
    const countAt = w.reserve(1);
    let count = 0;
    let next = 0;
    for (let i = 0; i < all.length; i++) {
      const at = (cursor + i) % all.length;
      const replica = all[at] as Replica;
      if (count === 255 || (count > 0 && w.length + this.recordBytes > limit)) {
        next = at;
        break;
      }
      if (!isHost && replica.owner !== self) continue;
      const headerKey = keyOf(replica.id, HEADER_SLOT);
      const isDue = (slot: number, version: number) =>
        delivery.isDue(keyOf(replica.id, slot), version, now, resendAfter);
      if (isHost) {
        const goneKey = keyOf(replica.id, GONE_SLOT);
        const had = delivery.knows(headerKey);
        const gets =
          !replica.dead &&
          (replica.owner === peerPlayer || !isVisible || isVisible(replica.eid, had));
        if (!gets) {
          if (!had && (!this.isLeaving(replica.id, delivery) || !isDue(GONE_SLOT, GONE_VERSION)))
            continue;
          if (had) removed.push(replica.id);
          w.u32(replica.id).u8(FLAG_GONE);
          told.push({ key: goneKey, version: GONE_VERSION });
          count++;
          continue;
        }
        // It came back. Whether the peer still has it or not, it gets everything again.
        if (delivery.knows(goneKey)) introduced.push(goneKey);
      }
      const lacksHeader = isHost && !delivery.has(headerKey, replica.headerVersion);
      // Its owner knows better, except while it does not know that it is the owner.
      if (isHost && replica.owner === peerPlayer && !lacksHeader) continue;
      let due = lacksHeader && isDue(HEADER_SLOT, replica.headerVersion);
      let changed = 0;
      let present = 0;
      replica.versions.forEach((version, slot) => {
        if (replica.data[slot]) present |= 1 << slot;
        if (delivery.has(keyOf(replica.id, slot), version)) return;
        if (isDue(slot, version)) due = true;
        // An entity appears with everything it has.
        else if (!lacksHeader) return;
        changed |= 1 << slot;
      });
      if (!due) continue;
      w.u32(replica.id).u8(isHost ? (lacksHeader ? FLAG_HEADER : 0) : onWire(replica));
      if (lacksHeader) {
        w.u8(replica.owner).u8(onWire(replica)).u16(replica.kind);
        told.push({ key: headerKey, version: replica.headerVersion });
      }
      w.u16(changed).u16(present).u8(replica.jumps);
      replica.data.forEach((bytes, slot) => {
        if (!(changed & (1 << slot))) return;
        if (bytes) w.raw(bytes);
        if (bytes && this.isInterpolated(slot)) {
          w.u16(Math.min(0xffff, Math.max(0, now - (replica.movingSince[slot] as number))));
        }
        told.push({ key: keyOf(replica.id, slot), version: replica.versions[slot] as number });
      });
      count++;
    }
    w.patchU8(countAt, count);
    return next;
  }

  acceptState(
    delivery: Delivery,
    told: Told[],
    removed: number[],
    introduced: number[],
    now: number,
  ) {
    for (const id of removed) forgetSlots(delivery, id);
    for (const key of introduced) delivery.forget(key);
    delivery.accepted(told, now);
  }

  clearView() {
    for (const replica of this.byId.values()) {
      this.delete(replica);
      this.world.destroyImmediate(replica.eid);
    }
  }

  /** Plan without consuming delivery credit. Even a removal can be declined by the transport. */
  project(
    delivery: Delivery,
    seat: number,
    self: number,
    priority: HostProjection<unknown, unknown>["priority"],
    baseline: boolean,
    now: number,
    splits?: ReturnType<SparseView["resumeTransfers"]>,
  ): ProjectedRecord[] {
    const result: ProjectedRecord[] = [];
    // Each record owns its bytes, including records frozen for later baseline parts.
    const writer = (this.projectionWriter ??= new ByteWriter());
    for (const replica of this.byId.values()) {
      const { id, eid, data, versions, jumps } = replica;
      if (id === self) continue;
      const known = !baseline && delivery.knows(keyOf(id, HEADER_SLOT));
      const level = replica.dead ? "hidden" : priority(eid, seat, known);
      if (level === "hidden") {
        if (known)
          result.push({
            id,
            present: 0,
            jump: 0,
            priority: 0,
            turn: 0,
            bytes: writer.reset().u32(id).u8(FLAG_GONE).bytes().slice(),
            told: [{ key: keyOf(id, GONE_SLOT), version: GONE_VERSION }],
            reset: true,
          });
        continue;
      }
      const header = !known;
      let changed = 0,
        present = 0;
      for (let slot = 0; slot < versions.length; slot++) {
        if (data[slot]) present |= 1 << slot;
        if (header || delivery.isDue(keyOf(id, slot), versions[slot]!, now, 250))
          changed |= 1 << slot;
      }
      if (!header && !changed) continue;
      if (splits) {
        const rows = splits.previous.get(id);
        if (rows) splits.visible.set(id, rows);
      }

      const told: Told[] = [];
      const w = writer
        .reset()
        .u32(id)
        .u8(header ? FLAG_HEADER : 0);
      if (header) {
        told.push({ key: keyOf(id, HEADER_SLOT), version: replica.headerVersion });
        w.u8(HOST).u8(onWire(replica)).u16(replica.kind);
      }
      w.u16(changed).u16(present).u8(jumps);
      for (let slot = 0; slot < data.length; slot++) {
        if (!(changed & (1 << slot))) continue;
        told.push({ key: keyOf(id, slot), version: versions[slot]! });
        const bytes = data[slot];
        if (!bytes) continue;
        w.raw(bytes);
        if (this.isInterpolated(slot))
          w.u16(Math.min(65535, Math.max(0, now - replica.movingSince[slot]!)));
      }
      result.push({
        id,
        present,
        jump: jumps,
        bytes: w.bytes().slice(),
        priority: { urgent: 1, near: 2, far: 3 }[level],
        turn: baseline ? 0 : delivery.turn(replica),
        told,
        reset: header,
      });
    }
    return result.sort((a, b) => a.priority - b.priority || a.turn - b.turn || a.id - b.id);
  }

  acceptProjection(
    delivery: Delivery,
    records: readonly ProjectedRecord[],
    now: number,
    reset: boolean,
  ) {
    if (reset) delivery.resetParts();
    const told: Told[] = [];
    for (const record of records) {
      if (record.reset) forgetSlots(delivery, record.id);
      if (!record.releaseOnly) delivery.served(this.byId.get(record.id)!);
      told.push(...record.told);
    }
    delivery.accepted(told, now);
  }

  /** Check the entire candidate, including transient sparse capacity, before touching the Arena. */
  prepareProjection(
    records: readonly PublicRecord[],
    self: number,
    tick: number,
    projection: ProjectionKind,
    spawned: (eid: EntityId, kind: number) => void,
  ) {
    const { world, byId } = this;
    const baseline = projection !== "delta";
    const ids = new Set([self]);
    const remove = new Set<Replica>();
    const previousSelf = byId.get(self);
    if (baseline && previousSelf && (previousSelf.kind !== 0 || previousSelf.data.some(Boolean)))
      remove.add(previousSelf);
    let additions = !previousSelf || remove.has(previousSelf) ? 1 : 0;
    for (const record of records) {
      const { id } = record;
      const current = byId.get(id);
      requireWire(!ids.has(id), "duplicate actor " + id);
      ids.add(id);
      if (record.gone) {
        requireWire(!baseline && current, "removal of unknown actor " + id);
        remove.add(current);
        continue;
      }
      requireWire(record.header || (!baseline && current), "missing entry for actor " + id);
      if (current && record.header && current.kind !== record.header.kind) {
        requireWire(baseline, "changed kind for actor " + id);
        remove.add(current);
      }
      if (!current || remove.has(current)) additions++;
      if (!record.header && current) {
        requireWire(
          current.jumps === record.jump || !(record.present & ~record.changed),
          "incomplete jump for actor " + id,
        );
        current.data.forEach((bytes, slot) => {
          if (!(record.changed & (1 << slot)))
            requireWire(
              !!bytes === !!(record.present & (1 << slot)),
              "missing component change for actor " + id,
            );
        });
      }
    }
    if (baseline)
      for (const replica of byId.values()) if (!ids.has(replica.id)) remove.add(replica);
    requireWire(
      world.aliveCount - remove.size + additions <= world.maxEntities,
      "replica entity capacity exceeded",
    );
    this.components.forEach(({ def }, slot) => {
      if (def.storage !== "sparse") return;
      let count = world.componentCount(def);
      for (const r of remove) if (world.has(r.eid, def)) count--;
      for (const r of records) {
        if (r.gone) continue;
        const old = byId.get(r.id);
        count +=
          Number(!!(r.present & (1 << slot))) -
          Number(!!old && !remove.has(old) && world.has(old.eid, def));
      }
      requireWire(count <= def.capacity, def.name + " sparse capacity exceeded");
    });
    return () => {
      const born: Replica[] = [];
      for (const r of remove) {
        this.delete(r);
        world.destroyImmediate(r.eid);
      }
      const ensure = (id: number, kind: number) => {
        const old = byId.get(id);
        if (old) return old;
        const r = this.spawn(id, HOST, kind);
        born.push(r);
        return r;
      };
      ensure(self, 0);
      // Release all absent components before adding, including moves between sparse rows.
      for (const record of records) {
        if (record.gone) continue;
        const r = ensure(record.id, record.header?.kind ?? 0);
        this.components.forEach(({ def }, i) => {
          if (!(record.present & (1 << i)) && r.data[i]) {
            world.remove(r.eid, def);
            r.data[i] = undefined;
            r.samples[i]!.length = 0;
          }
        });
      }
      for (const record of records) {
        if (record.gone) continue;
        const r = byId.get(record.id)!;
        const jumped = r.jumps !== record.jump;
        const continuing =
          !jumped &&
          (!record.header ||
            (projection === "resync" && r.headerVersion === record.header.version));
        r.jumps = record.jump;
        if (record.header) r.headerVersion = record.header.version;
        record.slots.forEach((slot, i) => {
          if (!slot) return;
          // Replacing a sample at the same tick cannot establish motion. A baseline
          // may keep that evidence across a control reset, never the old values.
          const samples = r.samples[i]!;
          const previous = samples.at(-1);
          const confirmed =
            continuing && !!previous && (previous.continuing || tick > previous.time);
          if (record.header || jumped) samples.length = 0;
          else if (previous?.time === tick) samples.pop();
          const def = this.components[i]!.def;
          if (world.has(r.eid, def)) world.set(r.eid, def, slot.values);
          else world.add(r.eid, def, slot.values);
          r.data[i] = slot.bytes;
          samples.push({ time: tick, values: slot.values, continuing: confirmed });
          if (samples.length > MAX_SAMPLES) samples.shift();
        });
      }
      return () => {
        for (const r of born) spawned(r.eid, r.kind);
      };
    };
  }

  /** Reads one packet of a client, about the entities it owns. */
  readFromClient(
    r: ByteReader,
    player: number,
    source: Source,
    delivery: Delivery,
    { time, now }: Arrival,
  ) {
    for (let count = r.u8(); count > 0; count--) {
      const replica = this.byId.get(r.u32());
      // The owner may have changed while this was on its way, also to somebody else and back.
      const version = r.u8();
      const accepted =
        replica?.owner === player && onWire(replica) === version && !replica.dead
          ? replica
          : undefined;
      // Samples are in the time of their source.
      if (accepted && accepted.source !== source) clearSamples(accepted);
      if (accepted) accepted.source = source;
      this.readComponents(r, accepted, delivery, { time, now, atOnce: false, isTrusted: false });
    }
  }

  /** Reads one packet of the host. */
  readFromHost(
    r: ByteReader,
    self: number,
    source: Source,
    delivery: Delivery,
    { time, now }: Arrival,
    onSpawn: (replica: Replica) => void,
  ): void {
    for (let count = r.u8(); count > 0; count--) {
      const id = r.u32();
      const flags = r.u8();
      let replica = this.byId.get(id);
      if (flags === FLAG_GONE) {
        if (!replica) continue;
        // It may come back, and then starts anew.
        forgetSlots(delivery, id);
        this.delete(replica);
        this.world.destroyImmediate(replica.eid);
        continue;
      }
      if (flags !== 0 && flags !== FLAG_HEADER) throw new MalformedMessage("unknown entity flags");
      let isNew = false;
      let ownerIsNew = false;
      if (flags === FLAG_HEADER) {
        const [owner, version, kind] = [r.u8(), r.u8(), r.u16()];
        if (!replica) {
          isNew = true;
          replica = this.spawn(id, owner, kind);
          replica.headerVersion = version;
        } else if (onWire(replica) !== version) {
          ownerIsNew = true;
          // Those that are left from before we had it.
          if (replica.owner === self) clearSamples(replica);
          replica.owner = owner;
          replica.headerVersion = version;
          if (this.world.isAlive(replica.eid)) {
            this.world.setField(replica.eid, Networked, "owner", owner);
          }
        }
        replica.source = source;
      }
      const own = replica?.owner === self;
      const isKnownBetter = own && !isNew && !ownerIsNew;
      // An owner goes on from the state the host gave it, not from where it was shown.
      const atOnce = isNew || own;
      const target = isKnownBetter ? undefined : replica;
      this.readComponents(r, target, delivery, { time, now, atOnce, isTrusted: true });
      if (isNew && replica) onSpawn(replica);
    }
  }

  /** Moves the entities of others to where they were `delayOf(source)` milliseconds ago. */
  interpolate(player: number, now: number, delayOf: (source: Source) => number): void {
    for (const replica of this.byId.values()) {
      const { source } = replica;
      if (replica.owner === player || source?.clockOffset === undefined || replica.dead) continue;
      const time = now + source.clockOffset - delayOf(source);
      this.components.forEach(({ def, interpolate }, slot) => {
        const samples = replica.samples[slot] as Sample[];
        if (samples.length < 2 || !this.world.has(replica.eid, def)) return;
        while (samples.length > 2 && (samples[1] as Sample).time <= time) samples.shift();
        const [a, b] = samples as [Sample, Sample];
        const t = Math.max(0, Math.min(1, (time - a.time) / (b.time - a.time)));
        const patch: Record<string, number> = {};
        for (const [field, how] of interpolate) {
          const [from, to] = [a.values[field] as number, b.values[field] as number];
          // Arrived: exactly the owner's value, not one a turn away.
          patch[field] =
            t === 1 ? to : from + (how === "angle" ? angleDelta(from, to) : to - from) * t;
        }
        this.world.set(replica.eid, def, patch);
        // Arrived, and nothing to move until there is news.
        if (t === 1) samples.shift();
      });
    }
  }

  private spawn(id: number, owner: number, kind: number): Replica {
    return this.withCapacity(() => this.add(id, this.world.spawn(), owner, kind));
  }

  /** A full World is the fault of whoever asked for one entity too many. */
  private withCapacity<T>(run: () => T): T {
    try {
      return run();
    } catch (error) {
      if (!(error instanceof EcsError) || error.code !== "CAPACITY_EXCEEDED") throw error;
      throw new MalformedMessage(`too much for this World: ${error.message}`, { cause: error });
    }
  }

  /** Reads the components of one record; `replica` is undefined when they must be skipped. */
  private readComponents(
    r: ByteReader,
    replica: Replica | undefined,
    delivery: Delivery,
    how: Arrival & {
      /** Whether to show it at once instead of moving there. */
      readonly atOnce: boolean;
      /** Whether it comes from the host, which may do everything. */
      readonly isTrusted: boolean;
    },
  ): void {
    const [changed, present, jumps] = [r.u16(), r.u16(), r.u8()];
    if (changed >> this.components.length) throw new MalformedMessage("an unknown component");
    this.components.forEach((component, slot) => {
      if (!(changed & (1 << slot))) return;
      const isPresent = (present & (1 << slot)) !== 0;
      const bytes = isPresent ? r.raw(component.codec.byteLength).slice() : undefined;
      const values = bytes && component.codec.decode(bytes);
      const movingFor = isPresent && this.isInterpolated(slot) ? r.u16() : 0;
      if (!replica || !this.world.isAlive(replica.eid)) return;
      if (!how.isTrusted) checkClaim(component, values, replica.data[slot] !== undefined);
      const jumped = replica.seenJumps[slot] !== jumps;
      replica.jumps = replica.seenJumps[slot] = jumps;
      replica.movingSince[slot] = how.now - movingFor;
      replica.changedAt[slot] = how.now;
      replica.data[slot] = bytes;
      (replica.versions[slot] as number)++;
      delivery.know(keyOf(replica.id, slot), replica.versions[slot] as number);
      if (values) {
        const atOnce = how.atOnce || jumped;
        this.apply(replica, slot, { time: how.time, values }, movingFor, atOnce);
      } else {
        this.world.remove(replica.eid, component.def);
      }
    });
  }

  private isInterpolated(slot: number): boolean {
    return (this.components[slot] as ReplicatedComponent).interpolate.length > 0;
  }

  private apply(
    replica: Replica,
    slot: number,
    { time, values }: Sample,
    movingFor: number,
    atOnce: boolean,
  ): void {
    const { def, interpolate } = this.components[slot] as ReplicatedComponent;
    const samples = replica.samples[slot] as Sample[];
    if (atOnce) samples.length = 0;
    if (!this.world.has(replica.eid, def)) {
      this.withCapacity(() => this.world.add(replica.eid, def, values));
      samples.length = 0;
    } else if (atOnce || interpolate.length === 0) {
      this.world.set(replica.eid, def, values);
    } else {
      const smooth = new Set(interpolate.map(([field]) => field));
      const rest = Object.entries(values).filter(([field]) => !smooth.has(field));
      this.world.set(replica.eid, def, Object.fromEntries(rest));
    }
    if (interpolate.length === 0) return;
    const last = samples.at(-1);
    if (!last) {
      // From where it is shown now, which is the same place unless somebody else decided about it until now.
      const shown = this.world.get(replica.eid, def);
      samples.push({ time: time - (replica.source?.interval ?? 0), values: shown });
    } else if (last.time < time - movingFor) {
      // It stood still until then; without this it would already have moved since `last`, only very slowly.
      samples.push({ time: time - movingFor, values: last.values });
    }
    if (time > (samples.at(-1) as Sample).time) samples.push({ time, values });
    if (samples.length > MAX_SAMPLES) samples.shift();
  }
}
