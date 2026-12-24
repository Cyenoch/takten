import type { ArenaBuffer, ArenaLayout, ArenaRange } from "./arena";
import type {
  AnyResourceDef,
  BinaryResourceDef,
  ComponentSchema,
  Cursor,
  RawResourceDef,
  ResizableRawResourceDef,
  RuntimeResourceDef,
} from "./schema";
import { SoATable, createCursor, planSchemaFields, schemaSignature } from "./storage";
import { EcsError } from "./types";
import type { World } from "./world";

interface RawEntry {
  /** All bytes it can have. */
  readonly room: Uint8Array;
  /** Those in use, as long as `length` did not change since. */
  view: Uint8Array;
  /** How many are in use, in the Arena; undefined if that never changes. */
  readonly length: Uint32Array | undefined;
}

interface RuntimeEntry {
  readonly def: RuntimeResourceDef<string, unknown>;
  value: unknown;
  /** False for a registered resource without `create()` until `setResource` gives it a value. */
  present: boolean;
}

/** Runs `visit` on every entry even if some throw, then rethrows the first error. */
function visitAll(entries: Iterable<RuntimeEntry>, visit: (entry: RuntimeEntry) => void): void {
  let firstError: unknown;
  let failed = false;
  for (const entry of entries) {
    if (!entry.present) continue;
    try {
      visit(entry);
    } catch (error) {
      if (!failed) {
        failed = true;
        firstError = error;
      }
    }
  }
  if (failed) throw firstError;
}

function notRegistered(kind: string, name: string): EcsError {
  return new EcsError(
    "RESOURCE_NOT_REGISTERED",
    `${kind} "${name}" is not registered in this World`,
  );
}

/**
 * World resources in three tiers:
 * - `binary`: one schema row inside the Arena (snapshotted, hashed, rolled back).
 * - `raw`: an opaque byte range inside the Arena (snapshotted, hashed, rolled back), of fixed length or resizable.
 * - `runtime`: any JS value outside the Arena; notified through `onRestore` after a rollback.
 */
export class ResourceRegistry {
  private readonly defs: readonly AnyResourceDef[];
  private readonly binaryRanges = new Map<number, ArenaRange[]>();
  private readonly rawRanges = new Map<number, ArenaRange>();
  private readonly lengthOffsets = new Map<number, number>();
  private readonly binaryCursors = new Map<number, Cursor<ComponentSchema>>();
  private readonly raws = new Map<number, RawEntry>();
  /**
   * Insertion-ordered, one entry per registered def: `onRestore` and `dispose` run in
   * registration order whenever the value was set.
   */
  private readonly runtime = new Map<number, RuntimeEntry>();

  constructor(defs: readonly AnyResourceDef[]) {
    this.defs = defs;
  }

  /** Pass 1: reserves Arena ranges and returns the layout signature of the Arena-backed tiers. */
  plan(layout: ArenaLayout): string {
    let signature = "";
    for (const def of this.defs) {
      if (def.kind === "binary") {
        this.binaryRanges.set(
          def.id,
          planSchemaFields(def.schema, (byteLength, align) => ({
            offset: layout.reserve(byteLength, align),
          })),
        );
        signature += `|bin:${JSON.stringify(def.name)}{${schemaSignature(def.schema)}}`;
      } else if (def.kind === "raw") {
        this.rawRanges.set(def.id, { offset: layout.reserve(def.byteLength, def.align) });
        signature += `|raw:${JSON.stringify(def.name)}:${def.byteLength}:${def.align}`;
      } else if (def.kind === "resizableRaw") {
        const lengthOffset = layout.reserve(4, 4);
        this.lengthOffsets.set(def.id, lengthOffset);
        this.rawRanges.set(
          def.id,
          layout.table(lengthOffset, def.maxByteLength, true, `resource:${def.name}`).column(1),
        );
        signature += `|resizable:${JSON.stringify(def.name)}:${def.maxByteLength}`;
      }
    }
    return signature;
  }

  /** Pass 2: binds Arena views and writes schema defaults. */
  bind(arena: ArenaBuffer): void {
    for (const def of this.defs) {
      if (def.kind === "binary") {
        const table = new SoATable(
          arena,
          def.schema,
          this.binaryRanges.get(def.id) ?? [],
          1,
          () => 1,
          def,
        );
        table.initAt(0);
        this.binaryCursors.set(def.id, createCursor(table).view);
      } else if (def.kind === "raw") {
        const view = arena.u8(this.rawRanges.get(def.id)?.offset ?? 0, def.byteLength);
        def.init?.(view);
        this.raws.set(def.id, { room: view, view, length: undefined });
      } else if (def.kind === "resizableRaw") {
        const room = arena.u8(this.rawRanges.get(def.id)?.offset ?? 0, def.maxByteLength);
        const length = arena.u32(this.lengthOffsets.get(def.id) ?? 0, 1);
        this.raws.set(def.id, { room, view: room.subarray(0, 0), length });
      }
    }
  }

  /**
   * Creates the runtime values. Runs last in World construction; if a `create()` throws, the
   * values already created are disposed before the error propagates.
   */
  createRuntime(): void {
    try {
      for (const def of this.defs) {
        if (def.kind !== "runtime") continue;
        const entry: RuntimeEntry = { def, value: undefined, present: false };
        this.runtime.set(def.id, entry);
        if (def.create !== undefined) {
          entry.value = def.create();
          entry.present = true;
        }
      }
    } catch (error) {
      this.dispose();
      throw error;
    }
  }

  binary<TSchema extends ComponentSchema>(
    def: BinaryResourceDef<string, TSchema>,
  ): Cursor<TSchema> {
    const cursor = this.binaryCursors.get(def.id);
    if (cursor === undefined) throw notRegistered("BinaryResource", def.name);
    // The registry is heterogeneous; the def is the only carrier of the row's schema type.
    return cursor as Cursor<TSchema>;
  }

  private rawEntry(def: RawResourceDef | ResizableRawResourceDef): RawEntry {
    const entry = this.raws.get(def.id);
    if (entry === undefined) throw notRegistered("RawResource", def.name);
    return entry;
  }

  raw(def: RawResourceDef | ResizableRawResourceDef): Uint8Array {
    const entry = this.rawEntry(def);
    if (entry.length !== undefined && entry.view.length !== entry.length[0]) {
      entry.view = entry.room.subarray(0, entry.length[0]);
    }
    return entry.view;
  }

  resize(def: ResizableRawResourceDef, byteLength: number): Uint8Array {
    const { length, room } = this.rawEntry(def) as RawEntry & { readonly length: Uint32Array };
    if (!Number.isInteger(byteLength) || byteLength < 0 || byteLength > room.length) {
      throw new EcsError(
        "CAPACITY_EXCEEDED",
        `RawResource "${def.name}" can have 0 to ${room.length} bytes, not ${byteLength}`,
        {
          capacity: {
            kind: "resource",
            name: def.name,
            required: byteLength,
            available: room.length,
            capacity: room.length,
            unit: "bytes",
          },
        },
      );
    }
    const before = length[0] as number;
    // When it grows too: somebody may have written through a view from when it was longer.
    room.fill(0, Math.min(before, byteLength), Math.max(before, byteLength));
    length[0] = byteLength;
    return this.raw(def);
  }

  get<TValue>(def: RuntimeResourceDef<string, TValue>): TValue {
    const entry = this.runtime.get(def.id);
    if (entry === undefined || !entry.present) {
      throw new EcsError(
        "RESOURCE_NOT_REGISTERED",
        `RuntimeResource "${def.name}" has no value in this World (register it with a create() or call setResource first)`,
      );
    }
    return entry.value as TValue;
  }

  set<TValue>(def: RuntimeResourceDef<string, TValue>, value: TValue): void {
    const existing = this.runtime.get(def.id);
    if (existing !== undefined) {
      existing.value = value;
      existing.present = true;
    } else {
      this.runtime.set(def.id, {
        def: def as RuntimeResourceDef<string, unknown>,
        value,
        present: true,
      });
    }
  }

  has(def: AnyResourceDef): boolean {
    if (def.kind === "binary") return this.binaryCursors.has(def.id);
    if (def.kind === "raw" || def.kind === "resizableRaw") return this.raws.has(def.id);
    return this.runtime.get(def.id)?.present === true;
  }

  /** Notifies every runtime value; if some throw, the rest still run and the first error is rethrown. */
  notifyRestore(world: World): void {
    visitAll(this.runtime.values(), (entry) => entry.def.onRestore?.(entry.value, world));
  }

  /** Disposes every runtime value; if some throw, the rest still run and the first error is rethrown. */
  dispose(): void {
    const entries = [...this.runtime.values()];
    this.runtime.clear();
    visitAll(entries, (entry) => entry.def.dispose?.(entry.value));
  }
}
