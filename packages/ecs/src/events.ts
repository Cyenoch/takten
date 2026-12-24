import { allocDefId } from "./schema";
import { EcsError } from "./types";

declare const EVENT_DEF_BRAND: unique symbol;

export interface EventDef<TName extends string = string, TPayload extends object = object> {
  readonly [EVENT_DEF_BRAND]: TPayload;
  readonly id: number;
  readonly name: TName;
  readonly factory: () => TPayload;
  reset?(ev: TPayload): void;
}

export type AnyEventDef = EventDef<string, object>;

export function defineEvent<const TName extends string, TPayload extends object>(
  name: TName,
  factory: () => TPayload,
  reset?: (ev: TPayload) => void,
): EventDef<TName, TPayload> {
  if (!name) {
    throw new EcsError("INVALID_CONFIG", "Event name must be a non-empty string");
  }
  return {
    id: allocDefId(),
    name,
    factory,
    reset,
  } as EventDef<TName, TPayload>;
}

/**
 * Removes the consumed prefix `[0, head)` of a pooled event buffer and returns the new count.
 * The consumed instances move behind the pending ones so the pool keeps them for reuse.
 */
function dropConsumed<T>(buf: T[], head: number, count: number): number {
  if (head < count) buf.push(...buf.splice(0, head));
  return count - head;
}

class EventChannel<T extends object> {
  readonly def: EventDef<string, T>;
  private writeBuf: T[] = [];
  private readBuf: T[] = [];
  writeCount = 0;
  readCount = 0;
  private writeHead = 0;
  private readHead = 0;
  /** Nesting depth of running drains: only the outermost one recycles consumed events. */
  private writeDrains = 0;
  private readDrains = 0;

  constructor(def: EventDef<string, T>) {
    this.def = def;
  }

  /** Events not yet delivered, in both buffers. */
  get pending(): number {
    return this.writeCount - this.writeHead + this.readCount - this.readHead;
  }

  /**
   * An event object is reused only through `reset`. Without one, every event comes fresh from
   * the factory: a reused object would show the emitter whatever an earlier event wrote, and
   * which event that was depends on history a rollback does not undo.
   */
  alloc(): T {
    const idx = this.writeCount;
    const reset = this.def.reset;
    let ev: T;
    if (reset !== undefined && idx < this.writeBuf.length) {
      ev = this.writeBuf[idx] as T;
      reset(ev);
    } else {
      ev = this.def.factory();
      this.writeBuf[idx] = ev;
    }
    this.writeCount = idx + 1;
    return ev;
  }

  /**
   * Visits every pending event exactly once, including events the visitor emits on this same
   * channel while draining (a nested drain continues where the outer one stopped).
   */
  drainWrite(visitor: (ev: Readonly<T>) => void): number {
    let visited = 0;
    this.writeDrains++;
    try {
      while (this.writeHead < this.writeCount) {
        visitor(this.writeBuf[this.writeHead++] as Readonly<T>);
        visited++;
      }
    } finally {
      // Also on a throwing visitor: the events it already got must not be delivered again.
      // A nested drain leaves them in place: recycling would let `alloc` hand out the event an
      // outer visitor is still reading.
      if (--this.writeDrains === 0) {
        this.writeCount = dropConsumed(this.writeBuf, this.writeHead, this.writeCount);
        this.writeHead = 0;
      }
    }
    return visited;
  }

  peekWrite(visitor: (ev: Readonly<T>, index: number) => void): number {
    const count = this.writeCount;
    const buf = this.writeBuf;
    for (let i = 0; i < count; i++) {
      visitor(buf[i] as Readonly<T>, i);
    }
    return count;
  }

  drainRead(visitor: (ev: Readonly<T>) => void): number {
    let visited = 0;
    this.readDrains++;
    try {
      while (this.readHead < this.readCount) {
        visitor(this.readBuf[this.readHead++] as Readonly<T>);
        visited++;
      }
    } finally {
      if (--this.readDrains === 0) {
        this.readCount = dropConsumed(this.readBuf, this.readHead, this.readCount);
        this.readHead = 0;
      }
    }
    return visited;
  }

  peekRead(visitor: (ev: Readonly<T>, index: number) => void): number {
    const count = this.readCount;
    const buf = this.readBuf;
    for (let i = 0; i < count; i++) {
      visitor(buf[i] as Readonly<T>, i);
    }
    return count;
  }

  swap(): void {
    const prevWrite = this.writeBuf;
    this.writeBuf = this.readBuf;
    this.readBuf = prevWrite;
    this.readCount = this.writeCount;
    this.writeCount = 0;
    this.writeHead = 0;
    this.readHead = 0;
  }

  clear(): void {
    this.writeCount = 0;
    this.readCount = 0;
    this.writeHead = 0;
    this.readHead = 0;
  }
}

/**
 * Double-buffered EventBus; allocation-free in steady state for events defined with a `reset`.
 * Note: Event references passed to `drain`/`peek` visitors are pooled and valid ONLY
 * during the synchronous callback. Async bridges (e.g. Effect PubSub) must clone fields out.
 */
export class EventBus {
  private readonly channels = new Map<number, EventChannel<object>>();
  private visitors = 0;
  private changes = 0;

  /** @internal Includes consumption of events already queued when the step began. */
  get mutationEpoch(): number {
    return this.changes;
  }

  register(def: AnyEventDef): void {
    if (!this.channels.has(def.id)) {
      this.channels.set(def.id, new EventChannel(def));
    }
  }

  private getOrCreate<T extends object>(def: EventDef<string, T>): EventChannel<T> {
    let ch = this.channels.get(def.id) as EventChannel<T> | undefined;
    if (ch === undefined) {
      ch = new EventChannel(def);
      this.channels.set(def.id, ch as unknown as EventChannel<object>);
    }
    return ch;
  }

  alloc<T extends object>(def: EventDef<string, T>): T {
    const event = this.getOrCreate(def).alloc();
    this.changes++;
    return event;
  }

  emit<T extends object>(def: EventDef<string, T>, fill: (ev: T) => void): void {
    fill(this.alloc(def));
  }

  /**
   * Synchronously drains the active write buffer (zero-alloc) and returns the drained count.
   * Events emitted on the same channel by the visitor are drained too, in FIFO order.
   */
  drain<T extends object>(def: EventDef<string, T>, visitor: (ev: Readonly<T>) => void): number {
    const ch = this.channels.get(def.id) as EventChannel<T> | undefined;
    if (ch === undefined) return 0;
    if (ch.writeCount > 0) this.changes++;
    this.visitors++;
    try {
      return ch.drainWrite(visitor);
    } finally {
      this.visitors--;
    }
  }

  peek<T extends object>(
    def: EventDef<string, T>,
    visitor: (ev: Readonly<T>, index: number) => void,
  ): number {
    const ch = this.channels.get(def.id) as EventChannel<T> | undefined;
    if (ch === undefined) return 0;
    this.visitors++;
    try {
      return ch.peekWrite(visitor);
    } finally {
      this.visitors--;
    }
  }

  count<T extends object>(def: EventDef<string, T>): number {
    const ch = this.channels.get(def.id);
    return ch === undefined ? 0 : ch.writeCount;
  }

  /** Synchronously drains the previous (post-`swap()`) read buffer. */
  drainRead<T extends object>(
    def: EventDef<string, T>,
    visitor: (ev: Readonly<T>) => void,
  ): number {
    const ch = this.channels.get(def.id) as EventChannel<T> | undefined;
    if (ch === undefined) return 0;
    if (ch.readCount > 0) this.changes++;
    this.visitors++;
    try {
      return ch.drainRead(visitor);
    } finally {
      this.visitors--;
    }
  }

  peekRead<T extends object>(
    def: EventDef<string, T>,
    visitor: (ev: Readonly<T>, index: number) => void,
  ): number {
    const ch = this.channels.get(def.id) as EventChannel<T> | undefined;
    if (ch === undefined) return 0;
    this.visitors++;
    try {
      return ch.peekRead(visitor);
    } finally {
      this.visitors--;
    }
  }

  readCount<T extends object>(def: EventDef<string, T>): number {
    const ch = this.channels.get(def.id);
    return ch === undefined ? 0 : ch.readCount;
  }

  /** @internal A visitor still holds a reference to a pooled event. */
  assertIdle(operation: string): void {
    if (this.visitors !== 0) {
      throw new EcsError("INVALID_OPERATION", `${operation}() cannot run inside an event visitor`);
    }
  }

  /** Throws inside an event visitor. */
  swap(): void {
    this.assertIdle("EventBus.swap");
    for (const ch of this.channels.values()) {
      if (ch.pending > 0) this.changes++;
      ch.swap();
    }
  }

  /** Events not yet delivered, over every channel and both buffers. */
  pendingCount(): number {
    let total = 0;
    for (const ch of this.channels.values()) total += ch.pending;
    return total;
  }

  /** Drops every pending event in both buffers of every channel (pooled objects are kept). */
  clearAll(): void {
    this.assertIdle("EventBus.clearAll");
    for (const ch of this.channels.values()) {
      if (ch.pending > 0) this.changes++;
      ch.clear();
    }
  }
}
