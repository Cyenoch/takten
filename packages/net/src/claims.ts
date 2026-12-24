import { i16, u32, u8, type ComponentSchema, type ComponentSnapshot } from "@takten/ecs";

import { MalformedMessage } from "./bytes";
import { checkedInteger } from "./plugin";
import type { RoomFence, WorldClient, WorldHost } from "./replication";
import { defineNetMessage, type NetMessage } from "./replicationPlugin";
import type { Values } from "./schemaCodec";
import { log } from "./session";
import { HOST } from "./transport";

const MAX_U32 = 0xffff_ffff;
const MAX_I16 = 0x7fff;
const DEFAULT_MAX_PENDING = 1024;
const DEFAULT_MAX_PENDING_PER_SLOT = 128;
const DEFAULT_MAX_PENDING_STEPS = 300;
const DEFAULT_MAX_SEQ_GAPS = 256;

const RESERVED_CLAIM_KEYS = ["__seq"] as const;
const RESERVED_RESULT_KEYS = ["__order", "__claimSlot", "__claimSeq", "__killerSlot"] as const;

export interface ClaimChannelOptions<C extends ComponentSchema, R extends ComponentSchema> {
  /** Fields sent from claimant to the authoritative host. */
  readonly claim: C;
  /** Authoritative outcome fields broadcast reliably from the host to all views. */
  readonly result: R;
}

export interface ClaimChannel<
  C extends ComponentSchema = ComponentSchema,
  R extends ComponentSchema = ComponentSchema,
> {
  readonly name: string;
  readonly claimSchema: C;
  readonly resultSchema: R;
  readonly claimMessage: NetMessage;
  readonly resultMessage: NetMessage;
  /** Wire messages registered by `replicationPlugin({ claims: [...] })`. */
  readonly messages: readonly [NetMessage, NetMessage];
}

export function defineClaimChannel<
  const C extends ComponentSchema,
  const R extends ComponentSchema,
>(name: string, options: ClaimChannelOptions<C, R>): ClaimChannel<C, R> {
  for (const key of RESERVED_CLAIM_KEYS) {
    if (key in options.claim) {
      throw new Error(`[net] claim channel "${name}": "${key}" is reserved`);
    }
  }
  for (const key of RESERVED_RESULT_KEYS) {
    if (key in options.result) {
      throw new Error(`[net] claim channel "${name}": "${key}" is reserved`);
    }
  }
  const claimMessage = defineNetMessage(`${name}:claim`, {
    __seq: u32(0),
    ...options.claim,
  }) as unknown as NetMessage;
  const resultMessage = defineNetMessage(`${name}:result`, {
    __order: u32(0),
    __claimSlot: u8(0),
    __claimSeq: u32(0),
    __killerSlot: i16(-1),
    ...options.result,
  }) as unknown as NetMessage;
  return {
    name,
    claimSchema: options.claim,
    resultSchema: options.result,
    claimMessage,
    resultMessage,
    messages: [claimMessage, resultMessage],
  };
}

export interface ClaimMeta {
  /** Authenticated player slot that submitted this claim (`0` for host). */
  readonly slot: number;
  /** Monotonic 1-based sequence number assigned by `slot`. */
  readonly seq: number;
}

export type ClaimOutcome<R> =
  /** Target entity is not yet spawned/available on the host; suspend in arrival order. */
  | { readonly status: "pending" }
  /** Claim was consumed with no broadcast result (e.g. target already dead, or non-broadcast hit). */
  | { readonly status: "noop" }
  /** Claim settled with an authoritative result broadcast reliably to all views. */
  | {
      readonly status: "settled";
      readonly result: R;
      /** Authoritative winner/killer slot. Defaults to `meta.slot`; pass `-1` when unattributed. */
      readonly killerSlot?: number;
    };

export type PendingDropReason = "expired" | "overflow" | "disconnected" | "reset";

export interface HeldClaimEntry<C> {
  readonly slot: number;
  readonly seq: number;
  readonly claim: C;
  /** Fixed simulation steps this claim has waited in the pending queue. */
  readonly ageSteps: number;
}

export interface SettledClaim<R> {
  /** Monotonic 1-based sequence number in authoritative total settlement order. */
  readonly order: number;
  /** Authenticated player slot that submitted the settled claim. */
  readonly claimSlot: number;
  /** Per-sender sequence number (`seq`) of the settled claim. */
  readonly claimSeq: number;
  /** Authoritative winner/killer slot (`claimSlot` by default, or `-1` when unattributed). */
  readonly killerSlot: number;
  /** True only when `killerSlot >= 0` and equals this endpoint's local player slot. */
  readonly own: boolean;
  /** Authoritative outcome payload produced on the host. */
  readonly result: R;
}

export interface ClaimLedgerStats {
  readonly settled: number;
  readonly duplicates: number;
  readonly expired: number;
  readonly overflowed: number;
  readonly disconnected: number;
}

export interface ClaimLedgerOptions<C, R> {
  /** Target identifier of a claim, used to prevent newer claims for the same target from overtaking held ones. */
  readonly targetOf: (claim: C) => number;
  /** Optional custom blocking predicate (e.g. shared-HP multi-body targets). Defaults to equal `targetOf`. */
  readonly isBlockedBy?: (incoming: C, held: C) => boolean;
  /** Evaluates a claim in authoritative arrival order. */
  readonly settle: (claim: C, meta: ClaimMeta) => ClaimOutcome<R>;
  /** Invoked in strict `order` (`1, 2, ...`) whenever `settle` produces a `"settled"` outcome. */
  readonly onSettled?: (settled: Omit<SettledClaim<R>, "own">) => void;
  /** Invoked whenever a pending claim is evicted without settling. */
  readonly onDrop?: (entry: HeldClaimEntry<C>, reason: PendingDropReason) => void;
  /** Maximum claims held in the pending queue at once (`>= 1`). Default 1024. */
  readonly maxPending?: number;
  /** Maximum claims held in the pending queue for a single `slot` (`1..maxPending`). Default `min(128, maxPending)`. */
  readonly maxPendingPerSlot?: number;
  /** Maximum steps a pending claim may wait before expiring with `"expired"` (`>= 1`). Default 300. */
  readonly maxPendingSteps?: number;
  /** Maximum disjoint out-of-order `seq` gap intervals tracked per slot (`>= 1`). Default 256. */
  readonly maxSeqGaps?: number;
}

/**
 * Compact 1-based sequence deduplicator: `[1, floor)` plus up to `maxGaps` sorted disjoint `[start, end)` intervals.
 */
class SeenSeqs {
  private floor = 1;
  private readonly ranges: number[] = [];

  constructor(private readonly maxGaps: number) {}

  has(seq: number): boolean {
    if (seq < this.floor) return true;
    for (let i = 0; i < this.ranges.length; i += 2) {
      if (seq < (this.ranges[i] as number)) return false;
      if (seq < (this.ranges[i + 1] as number)) return true;
    }
    return false;
  }

  record(seq: number): void {
    if (this.has(seq)) return;
    if (seq === this.floor) {
      let next = seq + 1;
      if (this.ranges.length > 0 && this.ranges[0] === next) {
        next = this.ranges[1] as number;
        this.ranges.splice(0, 2);
      }
      this.floor = next;
      return;
    }
    let index = 0;
    while (index < this.ranges.length && (this.ranges[index + 1] as number) < seq) index += 2;
    if (this.ranges[index + 1] === seq) {
      this.ranges[index + 1] = seq + 1;
      if (this.ranges[index + 2] === seq + 1) {
        this.ranges[index + 1] = this.ranges[index + 3] as number;
        this.ranges.splice(index + 2, 2);
      }
    } else if (this.ranges[index] === seq + 1) {
      this.ranges[index] = seq;
    } else {
      this.ranges.splice(index, 0, seq, seq + 1);
      if (this.ranges.length > this.maxGaps * 2) {
        this.floor = this.ranges[1] as number;
        this.ranges.splice(0, 2);
      }
    }
  }

  reset(): void {
    this.floor = 1;
    this.ranges.length = 0;
  }
}

interface PendingRecord<C> {
  readonly slot: number;
  readonly seq: number;
  readonly claim: C;
  readonly target: number;
  ageSteps: number;
}

function assertSeq(seq: number): void {
  if (!Number.isInteger(seq) || seq < 1 || seq > MAX_U32) {
    throw new Error(`[net] claim seq ${seq} must be an integer in 1..${MAX_U32}`);
  }
}

function assertSlot(slot: number): void {
  if (!Number.isInteger(slot) || slot < 0 || slot > MAX_U32) {
    throw new Error(`[net] claim slot ${slot} must be a non-negative integer`);
  }
}

function validateKillerSlot(killerSlot: number): void {
  if (!Number.isInteger(killerSlot) || killerSlot < -1 || killerSlot > MAX_I16) {
    throw new Error(`[net] killerSlot ${killerSlot} must be an integer in -1..${MAX_I16}`);
  }
}

function incMap(map: Map<number, number>, key: number): void {
  map.set(key, (map.get(key) ?? 0) + 1);
}

function decMap(map: Map<number, number>, key: number): void {
  const next = (map.get(key) ?? 0) - 1;
  if (next <= 0) map.delete(key);
  else map.set(key, next);
}

/**
 * Pure deterministic total-order claim settlement engine with `(slot, seq)` deduplication and a bounded pending queue.
 */
export class ClaimLedger<C, R> {
  private readonly maxPending: number;
  private readonly maxPendingPerSlot: number;
  private readonly maxPendingSteps: number;
  private readonly maxSeqGaps: number;
  private readonly seenBySlot = new Map<number, SeenSeqs>();
  private readonly pendingBySlot = new Map<number, number>();
  private readonly heldTargetCounts = new Map<number, number>();
  private readonly pending: PendingRecord<C>[] = [];
  private readonly emitQueue: Omit<SettledClaim<R>, "own">[] = [];
  private draining = false;
  private drainWrite = 0;
  private drainRead = 0;
  private drainEnd = 0;
  private drainTargetCounts: Map<number, number> | undefined;
  private emitting = false;
  private epoch = 0;
  private nextOrder = 1;
  private settledCount = 0;
  private duplicateCount = 0;
  private expiredCount = 0;
  private overflowCount = 0;
  private disconnectedCount = 0;

  constructor(private readonly options: ClaimLedgerOptions<C, R>) {
    this.maxPending = checkedInteger(
      "maxPending",
      options.maxPending ?? DEFAULT_MAX_PENDING,
      1,
      65_536,
    );
    this.maxPendingPerSlot = checkedInteger(
      "maxPendingPerSlot",
      options.maxPendingPerSlot ?? Math.min(DEFAULT_MAX_PENDING_PER_SLOT, this.maxPending),
      1,
      this.maxPending,
    );
    this.maxPendingSteps = checkedInteger(
      "maxPendingSteps",
      options.maxPendingSteps ?? DEFAULT_MAX_PENDING_STEPS,
      1,
      600_000,
    );
    this.maxSeqGaps = checkedInteger(
      "maxSeqGaps",
      options.maxSeqGaps ?? DEFAULT_MAX_SEQ_GAPS,
      1,
      16_384,
    );
  }

  get pendingCount(): number {
    return this.draining
      ? this.pending.length - (this.drainRead - this.drainWrite)
      : this.pending.length;
  }

  get stats(): ClaimLedgerStats {
    return {
      settled: this.settledCount,
      duplicates: this.duplicateCount,
      expired: this.expiredCount,
      overflowed: this.overflowCount,
      disconnected: this.disconnectedCount,
    };
  }

  isSeen(slot: number, seq: number): boolean {
    assertSlot(slot);
    assertSeq(seq);
    return this.seenBySlot.get(slot)?.has(seq) ?? false;
  }

  /**
   * Processes one arriving claim in total order.
   * Returns `true` when settled, consumed (`"noop"`), or held in `pending`; `false` on duplicate, overflow, or cancellation.
   */
  receive(slot: number, seq: number, claim: C): boolean {
    assertSlot(slot);
    assertSeq(seq);
    const seen = this.seenFor(slot);
    if (seen.has(seq)) {
      this.duplicateCount++;
      return false;
    }
    const target = this.options.targetOf(claim);
    if (this.isBlockedByExisting(claim, target)) {
      if (!this.hold(slot, seq, claim, target)) return false;
      seen.record(seq);
      return true;
    }
    const epochBefore = this.epoch;
    const outcome = this.options.settle(claim, { slot, seq });
    if (this.epoch !== epochBefore || this.seenBySlot.get(slot) !== seen) {
      return false;
    }
    switch (outcome.status) {
      case "pending":
        if (!this.hold(slot, seq, claim, target)) return false;
        seen.record(seq);
        return true;
      case "noop":
        seen.record(seq);
        return true;
      case "settled": {
        const killerSlot = outcome.killerSlot ?? slot;
        validateKillerSlot(killerSlot);
        seen.record(seq);
        this.recordSettled(slot, seq, outcome.result, killerSlot);
        return true;
      }
    }
  }

  /** Attempts to settle held claims whose targets are now available, preserving arrival order. */
  drain(): number {
    return this.drainInternal(false);
  }

  /** Drains ready pending claims and ages still-pending claims by one step, evicting expired ones. */
  step(): void {
    this.drainInternal(true);
  }

  /** Purges pending claims and deduplication state for a disconnected player `slot`. */
  dropSlot(slot: number): number {
    assertSlot(slot);
    this.seenBySlot.delete(slot);
    return this.evictPending((entry) => entry.slot === slot, "disconnected");
  }

  /** Clears all pending claims and resets deduplication state (e.g. room transition or session teardown). */
  reset(): void {
    this.epoch++;
    this.seenBySlot.clear();
    this.emitQueue.length = 0;
    this.evictPending(() => true, "reset");
  }

  private evictPending(
    predicate: (entry: PendingRecord<C>) => boolean,
    reason: PendingDropReason,
  ): number {
    const evicted: PendingRecord<C>[] = [];
    const prevWrite = this.drainWrite;
    const prevRead = this.drainRead;
    const prevEnd = this.drainEnd;
    let newWrite = 0;
    let newRead = 0;
    let newEnd = 0;
    let write = 0;

    for (let read = 0; read < this.pending.length; read++) {
      if (this.draining && read >= prevWrite && read < prevRead) continue;
      const entry = this.pending[read] as PendingRecord<C>;
      if (predicate(entry)) {
        this.decrementCounts(entry);
        if (this.drainTargetCounts && read < prevWrite) {
          decMap(this.drainTargetCounts, entry.target);
        }
        evicted.push(entry);
        continue;
      }
      this.pending[write++] = entry;
      if (this.draining) {
        if (read < prevWrite) newWrite = write;
        if (read < prevRead) newRead = write;
        if (read < prevEnd) newEnd = write;
      }
    }
    this.pending.length = write;
    if (this.draining) {
      this.drainWrite = newWrite;
      this.drainRead = newRead;
      this.drainEnd = newEnd;
    }
    if (reason === "disconnected") {
      this.disconnectedCount += evicted.length;
    }
    for (let i = 0; i < evicted.length; i++) {
      this.options.onDrop?.(evicted[i] as PendingRecord<C>, reason);
    }
    return evicted.length;
  }

  private drainInternal(advanceStep: boolean): number {
    if (this.draining || this.pending.length === 0) return 0;
    this.draining = true;
    this.drainWrite = 0;
    this.drainRead = 0;
    this.drainEnd = this.pending.length;
    this.drainTargetCounts = this.options.isBlockedBy ? undefined : new Map<number, number>();
    const epochBefore = this.epoch;
    let resolved = 0;
    try {
      while (this.drainRead < this.drainEnd) {
        const entry = this.pending[this.drainRead] as PendingRecord<C>;
        const blocked = this.drainTargetCounts
          ? (this.drainTargetCounts.get(entry.target) ?? 0) > 0
          : this.matchesRange(entry.claim, 0, this.drainWrite);
        if (blocked) {
          this.drainRead++;
          this.keepOrExpire(entry, advanceStep);
          continue;
        }
        let outcome: ClaimOutcome<R>;
        try {
          outcome = this.options.settle(entry.claim, { slot: entry.slot, seq: entry.seq });
        } catch (error) {
          if (this.epoch === epochBefore && this.pending[this.drainRead] === entry) {
            this.decrementCounts(entry);
            this.drainRead++;
          }
          throw error;
        }
        if (this.epoch !== epochBefore || this.pending[this.drainRead] !== entry) {
          continue;
        }
        this.drainRead++;
        switch (outcome.status) {
          case "pending":
            this.keepOrExpire(entry, advanceStep);
            break;
          case "noop":
            this.decrementCounts(entry);
            resolved++;
            break;
          case "settled":
            this.decrementCounts(entry);
            resolved++;
            this.recordSettled(
              entry.slot,
              entry.seq,
              outcome.result,
              outcome.killerSlot ?? entry.slot,
            );
            break;
        }
      }
    } finally {
      if (this.drainWrite !== this.drainRead) {
        const tailLen = this.pending.length - this.drainRead;
        for (let i = 0; i < tailLen; i++) {
          this.pending[this.drainWrite + i] = this.pending[this.drainRead + i] as PendingRecord<C>;
        }
        this.pending.length = this.drainWrite + tailLen;
      }
      this.draining = false;
      this.drainWrite = 0;
      this.drainRead = 0;
      this.drainEnd = 0;
      this.drainTargetCounts = undefined;
    }
    return resolved;
  }

  private keepOrExpire(entry: PendingRecord<C>, advanceStep: boolean): void {
    if (advanceStep) entry.ageSteps += 1;
    if (entry.ageSteps >= this.maxPendingSteps) {
      this.decrementCounts(entry);
      this.expiredCount++;
      this.options.onDrop?.(entry, "expired");
      return;
    }
    this.pending[this.drainWrite++] = entry;
    if (this.drainTargetCounts) incMap(this.drainTargetCounts, entry.target);
  }

  private hold(slot: number, seq: number, claim: C, target: number): boolean {
    const slotPending = this.pendingBySlot.get(slot) ?? 0;
    if (slotPending >= this.maxPendingPerSlot || this.pendingCount >= this.maxPending) {
      this.overflowCount++;
      this.options.onDrop?.({ slot, seq, claim, ageSteps: 0 }, "overflow");
      return false;
    }
    const entry: PendingRecord<C> = { slot, seq, claim, target, ageSteps: 0 };
    incMap(this.pendingBySlot, slot);
    incMap(this.heldTargetCounts, target);
    this.pending.push(entry);
    return true;
  }

  private decrementCounts(entry: PendingRecord<C>): void {
    decMap(this.pendingBySlot, entry.slot);
    decMap(this.heldTargetCounts, entry.target);
  }

  private isBlockedByExisting(incoming: C, target: number): boolean {
    if (!this.options.isBlockedBy) {
      return (this.heldTargetCounts.get(target) ?? 0) > 0;
    }
    return (
      this.matchesRange(incoming, 0, this.draining ? this.drainWrite : this.pending.length) ||
      (this.draining && this.matchesRange(incoming, this.drainRead, this.pending.length))
    );
  }

  private matchesRange(incoming: C, start: number, end: number): boolean {
    for (let i = start; i < end; i++) {
      const entry = this.pending[i] as PendingRecord<C>;
      if (this.options.isBlockedBy!(incoming, entry.claim)) return true;
    }
    return false;
  }

  private recordSettled(slot: number, seq: number, result: R, killerSlot: number): void {
    validateKillerSlot(killerSlot);
    const order = this.nextOrder++;
    this.settledCount++;
    this.emitQueue.push({
      order,
      claimSlot: slot,
      claimSeq: seq,
      killerSlot,
      result,
    });
    if (this.emitting) return;
    this.emitting = true;
    try {
      while (this.emitQueue.length > 0) {
        const next = this.emitQueue.shift() as Omit<SettledClaim<R>, "own">;
        this.options.onSettled?.(next);
      }
    } finally {
      this.emitting = false;
    }
  }

  private seenFor(slot: number): SeenSeqs {
    let seen = this.seenBySlot.get(slot);
    if (!seen) {
      seen = new SeenSeqs(this.maxSeqGaps);
      this.seenBySlot.set(slot, seen);
    }
    return seen;
  }
}

export interface SubmitClaimOptions {
  /** Explicit 1-based sequence number (e.g. when resending an unacknowledged claim). Auto-increments when omitted. */
  readonly seq?: number;
}

export interface ClaimSession<C, R> {
  /** This endpoint's local player slot (`0` on a playing host, `1..63` on a joined client, `undefined` otherwise). */
  readonly slot: number | undefined;
  /** Number of claims currently held locally or on the host waiting to settle. */
  readonly pendingCount: number;
  /** Submits a claim from this endpoint's local player, returning its 1-based `seq`. */
  submit(claim: C, options?: SubmitClaimOptions): number;
  /** Subscribes to authoritative settlement results in order. */
  onResult(listener: (settled: SettledClaim<R>) => void): () => void;
  /** Clears pending claims and resets sequence tracking (e.g. between rooms). */
  reset(): void;
  /** Detaches listeners and clears pending queues. */
  close(): void;
}

export interface HostClaimsOptions<C, R> extends Omit<ClaimLedgerOptions<C, R>, "onSettled"> {
  /** Whether the host machine itself has a local player in slot `0`. False for dedicated servers. Default true. */
  readonly plays?: boolean;
  /** Validates what a remote client claims; returning `false` disconnects only that client. */
  readonly isValid?: (claim: C, from: number) => boolean;
  /** Initial listener for authoritative settlement results on the host. */
  readonly onResult?: (settled: SettledClaim<R>) => void;
}

export interface HostClaimSession<C, R> extends ClaimSession<C, R> {
  readonly stats: ClaimLedgerStats;
  /** Attempts to settle pending claims immediately (e.g. right after a spawn system in the same step). */
  drain(): number;
}

export interface ClientClaimsOptions<R> {
  /** Initial listener for authoritative settlement results on this client. */
  readonly onResult?: (settled: SettledClaim<R>) => void;
  /** Maximum outbound claims buffered while the client handshake (`"joining"`) is in flight. Default 1024. */
  readonly maxPending?: number;
  /** Maximum disjoint `order` gaps tracked for duplicate result filtering. Default 256. */
  readonly maxSeqGaps?: number;
}

const attachedChannels = new WeakMap<object, Set<unknown>>();

function attachChannel(
  session: WorldClient | WorldHost,
  channel: unknown,
  name: string,
): () => void {
  if (session.predicted) throw new Error("[net] predicted sessions cannot attach claim channels");
  let set = attachedChannels.get(session);
  if (!set) {
    set = new Set();
    attachedChannels.set(session, set);
  }
  if (set.has(channel)) {
    throw new Error(`[net] claim channel "${name}" is already attached to this session`);
  }
  set.add(channel);
  return () => set.delete(channel);
}

function pickSchemaFields<S extends ComponentSchema>(schema: S, raw: Values): ComponentSnapshot<S> {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(schema)) {
    out[key] = raw[key];
  }
  return out as ComponentSnapshot<S>;
}

/**
 * Binds an authoritative claim channel to `WorldHost`: orders claims across all players by arrival, deduplicates
 * `(slot, seq)`, suspends claims targeting unspawned entities with bounded TTL/capacity, and broadcasts settled
 * outcomes with attribution reliably to all views.
 */
export function hostClaims<C extends ComponentSchema, R extends ComponentSchema>(
  host: WorldHost,
  channel: ClaimChannel<C, R>,
  options: HostClaimsOptions<ComponentSnapshot<C>, ComponentSnapshot<R>>,
): HostClaimSession<ComponentSnapshot<C>, ComponentSnapshot<R>> {
  type ClaimValues = ComponentSnapshot<C>;
  type ResultValues = ComponentSnapshot<R>;

  const detach = attachChannel(host, channel, channel.name);
  const plays = options.plays ?? true;
  const listeners = new Set<(settled: SettledClaim<ResultValues>) => void>();
  if (options.onResult) listeners.add(options.onResult);

  let nextHostSeq = 1;
  let closed = false;

  const ledger = new ClaimLedger<ClaimValues, ResultValues>({
    targetOf: options.targetOf,
    isBlockedBy: options.isBlockedBy,
    settle: options.settle,
    maxPending: options.maxPending,
    maxPendingPerSlot: options.maxPendingPerSlot,
    maxPendingSteps: options.maxPendingSteps,
    maxSeqGaps: options.maxSeqGaps,
    onDrop(entry, reason) {
      if ((reason === "expired" || reason === "overflow") && log.isEnabledFor("warning")) {
        log.warn("Dropped pending claim on {channel}: {reason}", {
          channel: channel.name,
          reason,
          slot: entry.slot,
          seq: entry.seq,
          ageSteps: entry.ageSteps,
        });
      }
      options.onDrop?.(entry, reason);
    },
    onSettled(settled) {
      const wirePayload: Record<string, unknown> = {
        __order: settled.order,
        __claimSlot: settled.claimSlot,
        __claimSeq: settled.claimSeq,
        __killerSlot: settled.killerSlot,
      };
      for (const key of Object.keys(channel.resultSchema)) {
        wirePayload[key] = (settled.result as Record<string, unknown>)[key];
      }
      host.send(channel.resultMessage, wirePayload as Values);
      const own = plays && settled.killerSlot >= 0 && settled.killerSlot === HOST;
      const localSettled: SettledClaim<ResultValues> = { ...settled, own };
      for (const listener of listeners) listener(localSettled);
    },
  });

  const unsubClaim = host.onMessage(channel.claimMessage, (raw, from) => {
    const seq = raw.__seq as number;
    if (!Number.isInteger(seq) || seq < 1 || seq > MAX_U32) {
      throw new MalformedMessage(`invalid claim seq ${seq}`);
    }
    const claim = pickSchemaFields(channel.claimSchema, raw);
    if (options.isValid && !options.isValid(claim, from)) {
      throw new MalformedMessage(`invalid ${channel.name}`);
    }
    ledger.receive(from, seq, claim);
  });

  const unsubResultGuard = host.onMessage(channel.resultMessage, () => {
    throw new MalformedMessage(`client sent host-only ${channel.name} result`);
  });

  const unsubEvents = host.onEvent((event) => {
    if (event.type === "leave") ledger.dropSlot(event.player);
    else if (event.type === "lost") ledger.reset();
  });

  const unsubStep = host.onBeforeStep(() => {
    ledger.step();
  });

  const close = () => {
    if (closed) return;
    closed = true;
    unsubClaim();
    unsubResultGuard();
    unsubEvents();
    unsubStep();
    unsubClose();
    ledger.reset();
    listeners.clear();
    detach();
  };

  const unsubClose = host.onClose(close);

  return {
    get slot(): number | undefined {
      return plays ? HOST : undefined;
    },
    get pendingCount(): number {
      return ledger.pendingCount;
    },
    get stats(): ClaimLedgerStats {
      return ledger.stats;
    },
    submit(claim: ClaimValues, submitOptions?: SubmitClaimOptions): number {
      if (closed) throw new Error(`[net] claim channel "${channel.name}" is closed`);
      if (!plays) {
        throw new Error(
          `[net] dedicated host (plays: false) has no local player slot to submit "${channel.name}"`,
        );
      }
      const seq = submitOptions?.seq ?? nextHostSeq;
      assertSeq(seq);
      if (seq >= nextHostSeq) nextHostSeq = seq + 1;
      ledger.receive(HOST, seq, claim);
      return seq;
    },
    drain(): number {
      return ledger.drain();
    },
    onResult(listener: (settled: SettledClaim<ResultValues>) => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    reset(): void {
      nextHostSeq = 1;
      ledger.reset();
    },
    close,
  };
}

/**
 * Binds an authoritative claim channel to `WorldClient`: submits sequenced claims to the host and delivers
 * deduplicated authoritative settlement results with `own` / `killerSlot` attribution.
 */
export function joinClaims<C extends ComponentSchema, R extends ComponentSchema>(
  client: WorldClient,
  channel: ClaimChannel<C, R>,
  options: ClientClaimsOptions<ComponentSnapshot<R>> = {},
): ClaimSession<ComponentSnapshot<C>, ComponentSnapshot<R>> {
  type ClaimValues = ComponentSnapshot<C>;
  type ResultValues = ComponentSnapshot<R>;

  const detach = attachChannel(client, channel, channel.name);
  const maxPending = checkedInteger(
    "maxPending",
    options.maxPending ?? DEFAULT_MAX_PENDING,
    1,
    65_536,
  );
  const maxSeqGaps = checkedInteger(
    "maxSeqGaps",
    options.maxSeqGaps ?? DEFAULT_MAX_SEQ_GAPS,
    1,
    16_384,
  );

  const listeners = new Set<(settled: SettledClaim<ResultValues>) => void>();
  if (options.onResult) listeners.add(options.onResult);

  const seenOrders = new SeenSeqs(maxSeqGaps);
  const joiningOutbox: Values[] = [];
  let nextSeq = 1;
  let closed = false;
  let hasConnected = client.status === "playing" || client.status === "spectating";
  let lastFence: RoomFence | undefined = hasConnected ? client.activeRoomFence : undefined;

  const sameFence = (a: RoomFence | undefined, b: RoomFence | undefined): boolean =>
    a === b ||
    (a !== undefined &&
      b !== undefined &&
      a.roomId === b.roomId &&
      a.fenceEpoch === b.fenceEpoch &&
      a.roomIncarnation === b.roomIncarnation);

  const resetClaimState = () => {
    joiningOutbox.length = 0;
    nextSeq = 1;
    seenOrders.reset();
  };

  const encodeClaimWire = (seq: number, claim: ClaimValues): Values => {
    const wire: Record<string, unknown> = { __seq: seq };
    for (const key of Object.keys(channel.claimSchema)) {
      wire[key] = (claim as Record<string, unknown>)[key];
    }
    return wire as Values;
  };

  const flushJoining = () => {
    while (joiningOutbox.length > 0 && client.status === "playing") {
      const next = joiningOutbox.shift() as Values;
      client.send(channel.claimMessage, next);
    }
  };

  const unsubResult = client.onMessage(channel.resultMessage, (raw) => {
    const order = raw.__order as number;
    const claimSlot = raw.__claimSlot as number;
    const claimSeq = raw.__claimSeq as number;
    const killerSlot = raw.__killerSlot as number;
    if (
      !Number.isInteger(order) ||
      order < 1 ||
      !Number.isInteger(claimSeq) ||
      claimSeq < 1 ||
      killerSlot < -1
    ) {
      throw new MalformedMessage(`invalid ${channel.name} settlement envelope`);
    }
    if (seenOrders.has(order)) return;
    seenOrders.record(order);
    const result = pickSchemaFields(channel.resultSchema, raw);
    const localPlayer = client.player;
    const own = killerSlot >= 0 && localPlayer !== undefined && killerSlot === localPlayer;
    const settled: SettledClaim<ResultValues> = {
      order,
      claimSlot,
      claimSeq,
      killerSlot,
      own,
      result,
    };
    for (const listener of listeners) listener(settled);
  });

  const unsubEvents = client.onEvent((event) => {
    if (event.type === "start" || event.type === "spectating") {
      const currentFence = client.activeRoomFence;
      if (hasConnected || (lastFence !== undefined && !sameFence(lastFence, currentFence))) {
        resetClaimState();
      }
      hasConnected = true;
      lastFence = currentFence;
      if (event.type === "start") {
        flushJoining();
      }
    } else if (event.type === "lost") {
      resetClaimState();
      hasConnected = false;
      lastFence = undefined;
    }
  });

  const close = () => {
    if (closed) return;
    closed = true;
    unsubResult();
    unsubEvents();
    unsubClose();
    joiningOutbox.length = 0;
    seenOrders.reset();
    listeners.clear();
    detach();
  };

  const unsubClose = client.onClose(close);

  return {
    get slot(): number | undefined {
      return client.player;
    },
    get pendingCount(): number {
      return joiningOutbox.length;
    },
    submit(claim: ClaimValues, submitOptions?: SubmitClaimOptions): number {
      if (closed) throw new Error(`[net] claim channel "${channel.name}" is closed`);
      const seq = submitOptions?.seq ?? nextSeq;
      assertSeq(seq);
      if (seq >= nextSeq) nextSeq = seq + 1;
      if (client.status === "playing") {
        client.send(channel.claimMessage, encodeClaimWire(seq, claim));
      } else if (client.status === "joining" && joiningOutbox.length < maxPending) {
        joiningOutbox.push(encodeClaimWire(seq, claim));
      }
      return seq;
    },
    onResult(listener: (settled: SettledClaim<ResultValues>) => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    reset(): void {
      joiningOutbox.length = 0;
      nextSeq = 1;
      seenOrders.reset();
    },
    close,
  };
}
