declare const ENTITY_ID_BRAND: unique symbol;
declare const SLOT_INDEX_BRAND: unique symbol;
declare const DENSE_INDEX_BRAND: unique symbol;

/**
 * 30-bit unsigned Smi entity handle: `(generation << 16) | slot`.
 * - Bits 0..15: slot index (`1..65535`; `0` is reserved for `NULL_ENTITY`)
 * - Bits 16..29: generation counter (`1..16383`; a slot is retired after its last one)
 * Max value is `0x3FFF_FFFF` (1,073,741,823), always a V8 Smi / JSC Int32.
 */
export type EntityId = number & { readonly [ENTITY_ID_BRAND]: "EntityId" };

/** Compact entity slot index in `1..maxEntities` (`0` is reserved sentinel). */
export type SlotIndex = number & { readonly [SLOT_INDEX_BRAND]: "SlotIndex" };

/** Packed dense index in `0..count-1` for `sparse` storage components. */
export type DenseIndex = number & { readonly [DENSE_INDEX_BRAND]: "DenseIndex" };

export const SLOT_BITS = 16;
export const SLOT_MASK = 0xffff;
export const GEN_BITS = 14;
export const GEN_MASK = 0x3fff;

/**
 * Rest-parameter type that rejects a callback returning a promise: cursors and loops end when
 * the callback returns, so an `async` callback would keep using them after its first `await`.
 */
export type SyncOnly<R> =
  R extends PromiseLike<unknown> ? [error: "this callback must be synchronous"] : [];
export const MAX_CAPACITY = 65535;
export const NULL_ENTITY = 0 as EntityId;

export function makeEntityId(slot: number, generation: number): EntityId {
  return (((generation & GEN_MASK) << SLOT_BITS) | (slot & SLOT_MASK)) as EntityId;
}

export function entitySlot(eid: EntityId): SlotIndex {
  return (eid & SLOT_MASK) as SlotIndex;
}

export function entityGeneration(eid: EntityId): number {
  return (eid >>> SLOT_BITS) & GEN_MASK;
}

export function isNullEntity(eid: EntityId): boolean {
  return eid === NULL_ENTITY;
}

export type EcsErrorCode =
  | "CAPACITY_EXCEEDED"
  | "INVALID_ENTITY"
  | "COMPONENT_NOT_REGISTERED"
  | "RELATION_NOT_REGISTERED"
  | "RESOURCE_NOT_REGISTERED"
  | "WORLD_DISPOSED"
  | "INVALID_CONFIG"
  | "SNAPSHOT_MISMATCH"
  | "SNAPSHOT_CORRUPT"
  | "READONLY_CURSOR"
  /** The entity is alive but does not carry the requested component. */
  | "MISSING_COMPONENT"
  /** The call is valid in general but not in the current state (re-entrancy, cycles, teardown). */
  | "INVALID_OPERATION";

export type EcsCapacityDetail = {
  readonly name: string;
  readonly required: number;
  readonly available: number;
  readonly capacity: number;
  readonly unit: "count" | "bytes";
} & (
  | { readonly kind: "entities" | "component" | "relation" | "resource" | "commands" }
  | {
      readonly kind: "field";
      readonly definitionKind: "component" | "resource";
      readonly definition: string;
    }
);

export class EcsError extends Error {
  readonly code: EcsErrorCode;
  readonly capacity?: EcsCapacityDetail;

  constructor(
    code: EcsErrorCode,
    message: string,
    options?: ErrorOptions & { readonly capacity?: EcsCapacityDetail },
  ) {
    super(`[ecs:${code}] ${message}`, options);
    this.name = "EcsError";
    this.code = code;
    if (options?.capacity !== undefined) {
      this.capacity = options.capacity;
    }
  }
}

export type Unsubscribe = () => void;

export const DISPOSE_SYMBOL: typeof Symbol.dispose =
  typeof Symbol.dispose === "symbol"
    ? Symbol.dispose
    : (Symbol.for("Symbol.dispose") as typeof Symbol.dispose);
