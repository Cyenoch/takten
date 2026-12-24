import {
  EcsError,
  MAX_CAPACITY,
  type AnyComponentDef,
  type AnyResourceDef,
  type ResizableRawResourceDef,
  type SparseComponentDef,
} from "@takten/ecs";

export type BudgetUnit = "count" | "bytes" | "work";

export interface BudgetUse {
  readonly owner: string;
  readonly resource: string;
  readonly used: number;
  readonly peak: number;
  readonly capacity: number;
  readonly rejected: number;
  readonly unit: BudgetUnit;
}

export interface CapacityInspection {
  forEachBudget(visit: (usage: Readonly<BudgetUse>) => void): void;
}

export interface BudgetWarning {
  readonly owner: string;
  readonly resource: string;
  readonly threshold: 80 | 95;
  readonly percent: number;
  readonly used: number;
  readonly capacity: number;
  readonly unit: BudgetUnit;
  readonly step: number;
}

export type BudgetWarningListener = (warning: Readonly<BudgetWarning>) => void;

export interface BudgetSample {
  readonly used: number;
  readonly capacity: number;
  readonly rejected?: number;
}

export type BudgetReader = () => BudgetSample;

export interface CapacityErrorOptions {
  readonly owner: string;
  readonly resource: string;
  readonly step: number;
  readonly required: number;
  readonly available: number;
  readonly capacity: number;
  readonly unit: BudgetUnit;
  readonly message: string;
  readonly cause?: unknown;
}

/** Explicit failure raised when an authoritative capacity limit is exceeded. */
export class CapacityError extends Error {
  readonly owner: string;
  readonly resource: string;
  readonly step: number;
  readonly required: number;
  readonly available: number;
  readonly capacity: number;
  readonly unit: BudgetUnit;

  constructor(options: CapacityErrorOptions) {
    super(options.message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "CapacityError";
    this.owner = options.owner;
    this.resource = options.resource;
    this.step = options.step;
    this.required = options.required;
    this.available = options.available;
    this.capacity = options.capacity;
    this.unit = options.unit;
  }
}

interface CapacityMeta {
  readonly plugin: string;
  readonly option: string;
  readonly hint: string;
}

/** The plugin option that makes room for more of a component. */
const raisedBy = new WeakMap<AnyComponentDef, CapacityMeta>();

/** The owning plugin and stable resource name for a resizable raw resource. */
const resourceOwnedBy = new WeakMap<AnyResourceDef, CapacityMeta>();

/** @internal Returns the owning plugin and resource name recorded by `withCapacity`. */
export function capacityOwnerOf(def: AnyComponentDef): CapacityMeta | undefined {
  return raisedBy.get(def);
}

/** @internal Returns the owning plugin and resource name recorded by `withResourceCapacity`. */
export function resourceOwnerOf(def: AnyResourceDef): CapacityMeta | undefined {
  return resourceOwnedBy.get(def);
}

/**
 * Tags a resizable raw resource definition with its owning plugin and stable budget resource ID
 * without altering the definition identity or Arena layout.
 */
export function withResourceCapacity<T extends ResizableRawResourceDef>(
  plugin: string,
  resource: string,
  def: T,
): T {
  resourceOwnedBy.set(def, {
    plugin,
    option: resource,
    hint: `${resource} of the ${plugin} plugin`,
  });
  return def;
}

/**
 * The same component with room for another number of entities: the World knows components by their id. `option` is
 * the key in the `capacity` option of the plugin. When the component gets full during startup or in a step, `App` names
 * that option in the error.
 */
export function withCapacity(
  plugin: string,
  option: string,
  def: SparseComponentDef,
  capacity = def.capacity,
): SparseComponentDef {
  if (!Number.isInteger(capacity) || capacity < 1 || capacity > MAX_CAPACITY) {
    throw new Error(
      `[${plugin}] capacity.${option} must be a whole number from 1 to ${MAX_CAPACITY}, got ${capacity}`,
    );
  }
  const sized = { ...def, capacity };
  raisedBy.set(sized, {
    plugin,
    option,
    hint: `capacity.${option} of the ${plugin} plugin`,
  });
  return sized;
}

interface MutableBudgetEntry {
  readonly key: string;
  readonly owner: string;
  readonly resource: string;
  readonly unit: BudgetUnit;
  used: number;
  peak: number;
  capacity: number;
  rejected: number;
  externalRejected: number;
  read: BudgetReader | undefined;
  latch80: boolean;
  latch95: boolean;
}

const WARN_LOW = 0.8;
const REARM_LOW = 0.75;
const WARN_HIGH = 0.95;
const REARM_HIGH = 0.9;

function budgetKey(owner: string, resource: string): string {
  return `${owner}\0${resource}`;
}

/**
 * Per-App budget registry tracking usage, peaks, rejections, and independent per-threshold
 * warning latches (80% rearming at 75%, 95% rearming at 90%).
 */
export class CapacityTracker implements CapacityInspection {
  private readonly entries: MutableBudgetEntry[] = [];
  private readonly byKey = new Map<string, MutableBudgetEntry>();
  private readonly warningListeners: BudgetWarningListener[] = [];

  register(
    owner: string,
    resource: string,
    unit: BudgetUnit,
    capacity: number,
    read?: BudgetReader,
  ): () => void {
    const key = budgetKey(owner, resource);
    const entry = this.ensureEntry(owner, resource, unit, capacity);
    entry.capacity = capacity;
    if (read !== undefined) entry.read = read;
    const target = entry;
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      if (this.byKey.get(key) !== target) return;
      this.byKey.delete(key);
      const idx = this.entries.indexOf(target);
      if (idx >= 0) this.entries.splice(idx, 1);
    };
  }

  has(owner: string, resource: string): boolean {
    return this.byKey.has(budgetKey(owner, resource));
  }

  record(
    owner: string,
    resource: string,
    used: number,
    capacity: number,
    unit: BudgetUnit = "count",
    rejectedDelta = 0,
    step?: number,
  ): void {
    const entry = this.ensureEntry(owner, resource, unit, capacity);
    entry.used = used;
    if (used > entry.peak) entry.peak = used;
    entry.capacity = capacity;
    if (rejectedDelta > 0) entry.externalRejected += rejectedDelta;
    entry.rejected = entry.externalRejected;
    if (step !== undefined) this.evaluateLatches(entry, step);
  }

  recordRejection(
    owner: string,
    resource: string,
    count = 1,
    unit: BudgetUnit = "count",
    used?: number,
    capacity?: number,
  ): void {
    if (count <= 0) return;
    const entry = this.ensureEntry(owner, resource, unit, capacity ?? 0);
    entry.externalRejected += count;
    if (used !== undefined) {
      entry.used = used;
      if (used > entry.peak) entry.peak = used;
    }
    if (capacity !== undefined && capacity > 0) {
      entry.capacity = capacity;
    }
    if (entry.read) {
      const sample = entry.read();
      entry.rejected = entry.externalRejected + (sample.rejected ?? 0);
    } else {
      entry.rejected = entry.externalRejected;
    }
  }

  /** Refreshes dynamic readers once, evaluates 80% / 95% warning latches, and optionally visits each entry. */
  sample(step: number, visit?: (usage: Readonly<BudgetUse>) => void): void {
    const { entries } = this;
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]!;
      this.refreshEntry(entry);
      this.evaluateLatches(entry, step);
      if (visit) visit(entry);
    }
  }

  hasWarningListeners(): boolean {
    return this.warningListeners.length > 0;
  }

  forEachBudget(visit: (usage: Readonly<BudgetUse>) => void): void {
    const { entries } = this;
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]!;
      this.refreshEntry(entry);
      visit(entry);
    }
  }

  onWarning(listener: BudgetWarningListener): () => void {
    this.warningListeners.push(listener);
    return () => {
      const idx = this.warningListeners.indexOf(listener);
      if (idx >= 0) this.warningListeners.splice(idx, 1);
    };
  }

  dispose(): void {
    this.warningListeners.length = 0;
  }

  private ensureEntry(
    owner: string,
    resource: string,
    unit: BudgetUnit,
    capacity: number,
  ): MutableBudgetEntry {
    const key = budgetKey(owner, resource);
    let entry = this.byKey.get(key);
    if (!entry) {
      entry = {
        key,
        owner,
        resource,
        unit,
        used: 0,
        peak: 0,
        capacity,
        rejected: 0,
        externalRejected: 0,
        read: undefined,
        latch80: false,
        latch95: false,
      };
      this.byKey.set(key, entry);
      this.entries.push(entry);
    }
    return entry;
  }

  private refreshEntry(entry: MutableBudgetEntry): void {
    if (!entry.read) return;
    const sample = entry.read();
    entry.used = sample.used;
    if (sample.used > entry.peak) entry.peak = sample.used;
    entry.capacity = sample.capacity;
    entry.rejected = entry.externalRejected + (sample.rejected ?? 0);
  }

  private evaluateLatches(entry: MutableBudgetEntry, step: number): void {
    const { capacity, used } = entry;
    if (!(capacity > 0)) return;
    const ratio = used / capacity;
    const percent = ratio * 100;

    if (!entry.latch80 && ratio >= WARN_LOW) {
      entry.latch80 = true;
      this.emitWarning(entry, 80, percent, step);
    } else if (entry.latch80 && ratio <= REARM_LOW) {
      entry.latch80 = false;
    }

    if (!entry.latch95 && ratio >= WARN_HIGH) {
      entry.latch95 = true;
      this.emitWarning(entry, 95, percent, step);
    } else if (entry.latch95 && ratio <= REARM_HIGH) {
      entry.latch95 = false;
    }
  }

  private emitWarning(
    entry: MutableBudgetEntry,
    threshold: 80 | 95,
    percent: number,
    step: number,
  ): void {
    if (this.warningListeners.length === 0) return;
    const warning: BudgetWarning = {
      owner: entry.owner,
      resource: entry.resource,
      threshold,
      percent,
      used: entry.used,
      capacity: entry.capacity,
      unit: entry.unit,
      step,
    };
    const listeners = this.warningListeners.slice();
    for (let i = 0; i < listeners.length; i++) {
      listeners[i]!(warning);
    }
  }
}

export interface BudgetBinding {
  readonly owner: string;
  readonly resource: string;
  readonly hint?: string;
}

export interface OverflowContext {
  readonly step: number;
  readonly tracker?: CapacityTracker;
  readonly componentBudgets?: ReadonlyMap<string, BudgetBinding>;
  readonly resourceBudgets?: ReadonlyMap<string, BudgetBinding>;
}

function fieldKeyPart(name: string): string {
  return name.replace(/[.:\\]/g, "\\$&");
}

/** @internal `error`, or if a capacity limit was exceeded, a `CapacityError` identifying owner, step, required and available capacity. */
export function explainOverflow(
  error: unknown,
  components: ReadonlyMap<string, AnyComponentDef>,
  context?: OverflowContext,
): unknown {
  let source = error;
  const seen = new Set<Error>();
  while (source instanceof Error && !seen.has(source)) {
    if (source instanceof CapacityError) {
      context?.tracker?.recordRejection(
        source.owner,
        source.resource,
        1,
        source.unit,
        source.available,
        source.capacity,
      );
      return source;
    }
    if (source instanceof EcsError && source.code === "CAPACITY_EXCEEDED") break;
    seen.add(source);
    source = source.cause;
  }
  if (!(source instanceof EcsError) || source.code !== "CAPACITY_EXCEEDED") return error;

  const step = context?.step ?? 0;
  const origMessage = error instanceof Error ? error.message : source.message;
  const detail = source.capacity;
  let owner = "ecs";
  let resource = !detail
    ? "capacity"
    : detail.kind === "entities" || detail.kind === "commands"
      ? detail.name
      : detail.kind + ":" + detail.name;
  const capacity = detail?.capacity ?? 0;
  const available = detail?.available ?? 0;
  const required = detail?.required ?? 1;
  const unit: BudgetUnit = detail?.unit ?? "count";
  let hint: string | undefined;

  if (detail?.kind === "field") {
    const prefix = detail.definitionKind === "resource" ? "field:resource:" : "field:";
    resource = prefix + fieldKeyPart(detail.definition) + "." + fieldKeyPart(detail.name);
  } else if (detail?.kind === "component") {
    const bound = context?.componentBudgets?.get(detail.name);
    if (bound) {
      owner = bound.owner;
      resource = bound.resource;
      hint = bound.hint;
    } else {
      const def = components.get(detail.name);
      const meta = def && raisedBy.get(def);
      owner = meta?.plugin ?? "ecs";
      resource = meta?.option ?? resource;
      hint = meta?.hint;
    }
  } else if (detail?.kind === "resource") {
    const bound = context?.resourceBudgets?.get(detail.name);
    if (bound) {
      owner = bound.owner;
      resource = bound.resource;
      hint = bound.hint;
    }
  }

  context?.tracker?.recordRejection(owner, resource, 1, unit, available, capacity);

  const prefix = `[capacity owner=${owner} resource=${resource} step=${step} required=${required} available=${available}]`;
  const message =
    hint !== undefined ? `${prefix} ${origMessage}; raise ${hint}` : `${prefix} ${origMessage}`;
  return new CapacityError({
    owner,
    resource,
    step,
    required,
    available,
    capacity,
    unit,
    message,
    cause: error,
  });
}
