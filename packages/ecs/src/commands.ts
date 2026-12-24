import {
  prepareBlueprintPayload,
  type BlueprintDef,
  type BlueprintEntry,
  type DataBlueprintEntry,
  type PreparedBlueprintPayload,
} from "./blueprint";
import type { AnyRelationDef, ExclusiveRelationDef, MultiRelationDef } from "./relations";
import type {
  AnyComponentDef,
  AnyDataComponentDef,
  ComponentInit,
  ComponentSchema,
  TagDef,
} from "./schema";
import { EcsError, NULL_ENTITY, type EntityId } from "./types";

const CMD_ADD = 1;
const CMD_ADD_TAG = 2;
const CMD_REMOVE = 3;
const CMD_DESTROY = 4;
const CMD_RELATE = 5;
const CMD_UNRELATE = 6;
const CMD_APPLY_BLUEPRINT = 7;
const CMD_APPLY_PREPARED_BLUEPRINT = 8;

type CommandDef = AnyComponentDef | AnyRelationDef | BlueprintDef | undefined;

/** Executed commands per `flush()` are capped at this multiple of the buffer capacity. */
const RUNAWAY_FLUSH_FACTOR = 16;

export interface CommandExecutor {
  reserveEntity(): EntityId;
  /** Marks `eid` pending-destroy; returns whether it is alive. */
  markDestroy(eid: EntityId): boolean;
  applyAdd(eid: EntityId, def: AnyDataComponentDef, init?: ComponentInit<ComponentSchema>): void;
  applyAddTag(eid: EntityId, def: TagDef): void;
  applyRemove(eid: EntityId, def: AnyComponentDef): void;
  applyDestroy(eid: EntityId): void;
  applyRelate(source: EntityId, rel: AnyRelationDef, target: EntityId): void;
  applyUnrelate(source: EntityId, rel: AnyRelationDef, target: EntityId): void;
  applyBlueprint(eid: EntityId, bp: BlueprintDef, overrides?: readonly BlueprintEntry[]): void;
}

/**
 * SoA-backed deferred command queue implementing two-phase structural mutations.
 * - `spawn()` reserves a 30-bit `EntityId` immediately; component bits activate on `flush()`.
 * - `destroy(eid)` marks `pendingDestroy` immediately while preserving slot stability until `flush()`.
 * - Commands targeting an entity that is no longer alive at `flush()` are dropped.
 *
 * `flush()` drains one FIFO queue: commands queued by hooks/observers while it runs are executed
 * by the same drain, after everything queued before them.
 */
export class Commands {
  private readonly executor: CommandExecutor;
  private readonly capacity: number;
  private readonly opKind: Uint8Array;
  private readonly opEid: Uint32Array;
  private readonly opTarget: Uint32Array;
  private readonly opDef: CommandDef[];
  private readonly opPayload: unknown[];
  /** Ring buffer: `count` commands starting at `head`, wrapping at `capacity`. */
  private head = 0;
  private count = 0;
  private enqueued = 0;
  private flushing = false;
  private closed = false;
  /**
   * `queuedDestroy[slot]` is the EntityId whose destroy command is in the queue, so a second
   * `destroy()` of the same entity takes no queue space. Keyed by the full id: a slot reused by
   * a new entity while the old command is still queued is a different entity.
   */
  private readonly queuedDestroy: Uint32Array;
  private queuedDestroys = 0;

  constructor(executor: CommandExecutor, capacity: number, maxEntities: number) {
    if (!Number.isInteger(capacity) || capacity <= 0) {
      throw new EcsError(
        "INVALID_CONFIG",
        `commandCapacity must be a positive integer, got ${capacity}`,
      );
    }
    this.executor = executor;
    this.capacity = capacity;
    this.opKind = new Uint8Array(capacity);
    this.opEid = new Uint32Array(capacity);
    this.opTarget = new Uint32Array(capacity);
    this.opDef = Array.from({ length: capacity });
    this.opPayload = Array.from({ length: capacity });
    this.queuedDestroy = new Uint32Array(maxEntities + 1);
  }

  /** Commands queued and not yet executed. */
  get pendingCount(): number {
    return this.count;
  }

  /** @internal Detect replacements even when a failed step leaves the queue the same size. */
  get enqueuedCount(): number {
    return this.enqueued;
  }

  /** True while `flush()` is executing commands (e.g. when observed from a hook). */
  get isFlushing(): boolean {
    return this.flushing;
  }

  /** Makes room for one more command or throws, before any side effect of the caller happens. */
  private reserveOp(): void {
    if (this.count < this.capacity && !this.closed) return;
    if (this.closed) {
      throw new EcsError("WORLD_DISPOSED", "Cannot queue commands on a disposed World");
    }
    throw new EcsError(
      "CAPACITY_EXCEEDED",
      `Deferred Commands buffer capacity (${this.capacity}) exceeded; flush more frequently or increase commandCapacity`,
      {
        capacity: {
          kind: "commands",
          name: "commands",
          required: this.capacity + 1,
          available: this.capacity,
          capacity: this.capacity,
          unit: "count",
        },
      },
    );
  }

  private pushOp(
    kind: number,
    eid: EntityId,
    target: EntityId,
    def: CommandDef,
    payload: unknown,
  ): void {
    let idx = this.head + this.count;
    if (idx >= this.capacity) idx -= this.capacity;
    this.opKind[idx] = kind;
    this.opEid[idx] = eid;
    this.opTarget[idx] = target;
    this.opDef[idx] = def;
    this.opPayload[idx] = payload;
    this.count++;
    this.enqueued++;
  }

  spawn(): EntityId {
    return this.executor.reserveEntity();
  }

  spawnBlueprint(bp: BlueprintDef, overrides?: readonly BlueprintEntry[]): EntityId {
    this.reserveOp();
    const eid = this.executor.reserveEntity();
    this.pushOp(CMD_APPLY_BLUEPRINT, eid, NULL_ENTITY, bp, overrides);
    return eid;
  }

  /** @internal Captures values from a fixed override layout in a reusable command payload. */
  prepareBlueprintSpawn(
    bp: BlueprintDef,
    overrides: readonly DataBlueprintEntry[],
  ): () => EntityId {
    if (overrides.length === 0) return () => this.spawnBlueprint(bp);
    const acquire = prepareBlueprintPayload(bp, overrides);
    return () => {
      const payload = acquire();
      try {
        this.reserveOp();
        const eid = this.executor.reserveEntity();
        this.pushOp(CMD_APPLY_PREPARED_BLUEPRINT, eid, NULL_ENTITY, undefined, payload);
        return eid;
      } catch (error) {
        payload.release();
        throw error;
      }
    };
  }

  add<TSchema extends ComponentSchema>(
    eid: EntityId,
    def: AnyDataComponentDef<TSchema>,
    init?: ComponentInit<TSchema>,
  ): void {
    this.reserveOp();
    this.pushOp(CMD_ADD, eid, NULL_ENTITY, def, init);
  }

  addTag(eid: EntityId, def: TagDef): void {
    this.reserveOp();
    this.pushOp(CMD_ADD_TAG, eid, NULL_ENTITY, def, undefined);
  }

  remove(eid: EntityId, def: AnyComponentDef): void {
    this.reserveOp();
    this.pushOp(CMD_REMOVE, eid, NULL_ENTITY, def, undefined);
  }

  /**
   * Marks `eid` pending-destroy now and destroys it on `flush()`. No-op if dead, or if this
   * queue already holds its destroy command. An entity that is marked but not queued
   * (`world.markDestroy`, a command dropped by `clear()`, a destroy interrupted by a throwing
   * listener) is queued, so it cannot stay marked forever. Throws `CAPACITY_EXCEEDED` on a full
   * queue before it looks at `eid`, so nothing is marked when it throws.
   */
  destroy(eid: EntityId): void {
    const slot = eid & 0xffff;
    if (this.queuedDestroy[slot] === eid) return;
    this.reserveOp();
    if (!this.executor.markDestroy(eid)) return;
    this.queuedDestroy[slot] = eid;
    this.queuedDestroys++;
    this.pushOp(CMD_DESTROY, eid, NULL_ENTITY, undefined, undefined);
  }

  relate(source: EntityId, rel: AnyRelationDef, target: EntityId): void {
    this.reserveOp();
    this.pushOp(CMD_RELATE, source, target, rel, undefined);
  }

  unrelate(source: EntityId, rel: ExclusiveRelationDef): void;
  unrelate(source: EntityId, rel: MultiRelationDef, target: EntityId): void;
  unrelate(source: EntityId, rel: AnyRelationDef, target: EntityId = NULL_ENTITY): void {
    this.reserveOp();
    this.pushOp(CMD_UNRELATE, source, target, rel, undefined);
  }

  /** Drops every queued command and rejects all further ones (the owning World was disposed). */
  close(): void {
    this.clear();
    this.closed = true;
  }

  /**
   * Drops every queued command. Entities reserved by `spawn()` stay alive and entities marked by
   * `destroy()` stay pending-destroy; safe to call from inside a running `flush()`.
   */
  clear(): void {
    let i = this.head;
    for (let k = 0; k < this.count; k++) {
      if (this.opKind[i] === CMD_APPLY_PREPARED_BLUEPRINT) {
        (this.opPayload[i] as PreparedBlueprintPayload).release();
      }
      this.opDef[i] = undefined;
      this.opPayload[i] = undefined;
      if (++i === this.capacity) i = 0;
    }
    this.head = 0;
    this.count = 0;
    if (this.queuedDestroys !== 0) {
      this.queuedDestroy.fill(0);
      this.queuedDestroys = 0;
    }
  }

  /**
   * Applies all queued commands in strict FIFO order, including those queued by hooks/observers
   * during the drain. A nested call from inside a hook is a no-op (the outer drain continues).
   * If a command throws, it is dropped, the rest stay queued, and the error propagates.
   */
  flush(): void {
    if (this.flushing) return;
    this.flushing = true;
    const budget = this.capacity * RUNAWAY_FLUSH_FACTOR;
    let executed = 0;
    try {
      while (this.count > 0) {
        if (++executed > budget) {
          this.clear();
          throw new EcsError(
            "INVALID_OPERATION",
            `flush() executed more than ${budget} commands; hooks/observers keep queueing commands in a loop`,
          );
        }
        // Consume the op before executing it so a throwing or re-entrant hook can never replay it.
        const i = this.head;
        this.head = i + 1 === this.capacity ? 0 : i + 1;
        this.count--;
        const kind = this.opKind[i] as number;
        const eid = this.opEid[i] as number as EntityId;
        const target = this.opTarget[i] as number as EntityId;
        const def = this.opDef[i];
        const payload = this.opPayload[i];
        this.opDef[i] = undefined;
        this.opPayload[i] = undefined;

        switch (kind) {
          case CMD_ADD:
            this.executor.applyAdd(
              eid,
              def as AnyDataComponentDef,
              payload as ComponentInit<ComponentSchema> | undefined,
            );
            break;
          case CMD_ADD_TAG:
            this.executor.applyAddTag(eid, def as TagDef);
            break;
          case CMD_REMOVE:
            this.executor.applyRemove(eid, def as AnyComponentDef);
            break;
          case CMD_DESTROY:
            // A reused slot may already hold the newer entity's entry; leave that one.
            if (this.queuedDestroy[eid & 0xffff] === eid) this.queuedDestroy[eid & 0xffff] = 0;
            this.queuedDestroys--;
            this.executor.applyDestroy(eid);
            break;
          case CMD_RELATE:
            this.executor.applyRelate(eid, def as AnyRelationDef, target);
            break;
          case CMD_UNRELATE:
            this.executor.applyUnrelate(eid, def as AnyRelationDef, target);
            break;
          case CMD_APPLY_BLUEPRINT:
            this.executor.applyBlueprint(
              eid,
              def as BlueprintDef,
              payload as readonly BlueprintEntry[] | undefined,
            );
            break;
          case CMD_APPLY_PREPARED_BLUEPRINT: {
            const prepared = payload as PreparedBlueprintPayload;
            try {
              this.executor.applyBlueprint(eid, prepared.blueprint);
            } finally {
              prepared.release();
            }
            break;
          }
        }
      }
      this.head = 0;
    } finally {
      this.flushing = false;
    }
  }
}

/**
 * External async-safe FIFO Command Inbox (Effect.ts / UI / Network boundary primitive).
 * Producers push commands at any time; the fixed-step simulation drains them deterministically
 * at the beginning of a step.
 */
export class CommandInbox<TCommand = unknown> {
  private readonly queue: TCommand[] = [];
  /** While draining: `queue[head, end)` is the part of the current batch not yet delivered. */
  private head = 0;
  private end = 0;
  private draining = false;

  /** Commands not yet delivered. */
  get size(): number {
    return this.queue.length - this.head;
  }

  push(cmd: TCommand): void {
    this.queue.push(cmd);
  }

  /**
   * Visits the commands queued when the call starts, in FIFO order, and returns how many it
   * delivered. Commands pushed by the visitor stay queued for the next drain. If the visitor
   * throws, the command it was given is dropped, the ones after it stay queued, and the error
   * propagates. A nested call throws; `clear()` from the visitor ends the drain.
   */
  drain(visitor: (cmd: TCommand) => void): number {
    if (this.draining) {
      throw new EcsError(
        "INVALID_OPERATION",
        "CommandInbox.drain() was re-entered from its own visitor; commands pushed while draining are delivered by the next drain",
      );
    }
    const queue = this.queue;
    this.end = queue.length;
    if (this.end === 0) return 0;

    let delivered = 0;
    this.draining = true;
    try {
      while (this.head < this.end) {
        const cmd = queue[this.head++] as TCommand;
        delivered++;
        visitor(cmd);
      }
    } finally {
      this.draining = false;
      queue.copyWithin(0, this.head);
      queue.length -= this.head;
      this.head = 0;
      this.end = 0;
    }
    return delivered;
  }

  /** Drops every undelivered command, including the rest of a batch being drained. */
  clear(): void {
    this.queue.length = 0;
    this.head = 0;
    this.end = 0;
  }
}
