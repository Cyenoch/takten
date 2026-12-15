/**
 * Tight opaque-pixel bounding box in original untrimmed source image coordinates
 * `[0..sourceWidth) x [0..sourceHeight)`.
 * Fully transparent images have `empty: true` with zero-area `[0, 0, 0, 0]`.
 */
export interface OpaqueBounds {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly sourceWidth: number;
  readonly sourceHeight: number;
  readonly empty: boolean;
}

/**
 * Deterministic manifest of opaque bounding boxes keyed by asset path.
 * `order` preserves canonical ASCII lexicographical key order.
 */
export interface OpaqueBoundsManifest<K extends string = string> {
  readonly order: readonly K[];
  readonly entries: Readonly<Record<K, OpaqueBounds>>;
}

export interface OpaqueBoundsClient<K extends string = string> {
  readonly manifest: OpaqueBoundsManifest<K>;
  keys(): readonly K[];
  has(id: string): id is K;
  find(id: K | (string & {})): OpaqueBounds | undefined;
  get(id: K | (string & {}), context?: string): OpaqueBounds;
  /** Tight non-empty bounds, `null` for fully transparent images, or `undefined` when absent from manifest. */
  rect(id: K | (string & {})): OpaqueBounds | null | undefined;
}

export const EMPTY_OPAQUE_BOUNDS_MANIFEST: OpaqueBoundsManifest<never> = Object.freeze({
  order: Object.freeze([]),
  entries: Object.freeze({}) as Readonly<Record<never, OpaqueBounds>>,
});

const hasOwn = Object.prototype.hasOwnProperty;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

function assertPositiveInt(value: unknown, label: string, prefix: string): asserts value is number {
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    throw new Error(`${prefix} ${label} must be a positive integer (got ${String(value)})`);
  }
}

function assertNonNegativeInt(
  value: unknown,
  label: string,
  prefix: string,
): asserts value is number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new Error(`${prefix} ${label} must be a non-negative integer (got ${String(value)})`);
  }
}

function assertValidOpaqueBounds(bounds: unknown, key: string): OpaqueBounds {
  const prefix = `[atlas] opaqueBounds (${key}):`;
  if (!isPlainObject(bounds)) {
    throw new Error(`${prefix} bounds must be a plain object`);
  }
  const { x, y, width, height, sourceWidth, sourceHeight, empty } = bounds;
  if (typeof empty !== "boolean") {
    throw new Error(`${prefix} empty must be a boolean (got ${String(empty)})`);
  }
  assertPositiveInt(sourceWidth, "sourceWidth", prefix);
  assertPositiveInt(sourceHeight, "sourceHeight", prefix);
  if (empty) {
    if (x !== 0 || y !== 0 || width !== 0 || height !== 0) {
      throw new Error(
        `${prefix} empty bounds must have [x, y, width, height] = [0, 0, 0, 0] (got [${String(x)}, ${String(y)}, ${String(width)}, ${String(height)}])`,
      );
    }
    return { x: 0, y: 0, width: 0, height: 0, sourceWidth, sourceHeight, empty: true };
  }
  assertNonNegativeInt(x, "x", prefix);
  assertNonNegativeInt(y, "y", prefix);
  assertPositiveInt(width, "width", prefix);
  assertPositiveInt(height, "height", prefix);
  if (x + width > sourceWidth || y + height > sourceHeight) {
    throw new Error(
      `${prefix} bounds (${x},${y} ${width}x${height}) exceed source ${sourceWidth}x${sourceHeight}`,
    );
  }
  return { x, y, width, height, sourceWidth, sourceHeight, empty: false };
}

function defineOwn(target: Record<string, OpaqueBounds>, key: string, value: OpaqueBounds): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function validateOpaqueBoundsManifest(raw: unknown): OpaqueBoundsManifest {
  if (!isPlainObject(raw)) {
    throw new Error("[atlas] opaqueBoundsManifest: manifest must be a plain object");
  }
  if (!hasOwn.call(raw, "order") || !Array.isArray(raw.order)) {
    throw new Error("[atlas] opaqueBoundsManifest: order must be an array");
  }
  if (!hasOwn.call(raw, "entries") || !isPlainObject(raw.entries)) {
    throw new Error("[atlas] opaqueBoundsManifest: entries must be a plain object");
  }

  const rawOrder = raw.order as readonly unknown[];
  const rawEntries = raw.entries;
  const order: string[] = [];
  const orderSet = new Set<string>();
  const entries: Record<string, OpaqueBounds> = {};

  for (let i = 0; i < rawOrder.length; i++) {
    const key = rawOrder[i];
    if (typeof key !== "string" || key.length === 0) {
      throw new Error(
        `[atlas] opaqueBoundsManifest: order[${i}] must be a non-empty string (got ${String(key)})`,
      );
    }
    if (i > 0) {
      const prev = order[i - 1]!;
      if (prev === key) {
        throw new Error(`[atlas] opaqueBoundsManifest: duplicate key "${key}" in order`);
      }
      if (prev > key) {
        throw new Error(
          `[atlas] opaqueBoundsManifest: order must be sorted in ascending ASCII order ("${prev}" before "${key}")`,
        );
      }
    }
    if (!hasOwn.call(rawEntries, key)) {
      throw new Error(`[atlas] opaqueBoundsManifest: missing entry "${key}" in entries`);
    }
    order.push(key);
    orderSet.add(key);
    defineOwn(entries, key, assertValidOpaqueBounds(rawEntries[key], key));
  }

  for (const entryKey of Object.keys(rawEntries)) {
    if (!orderSet.has(entryKey)) {
      throw new Error(
        `[atlas] opaqueBoundsManifest: extra entry "${entryKey}" in entries does not match order`,
      );
    }
  }

  return { order, entries };
}

/** Parse and strictly validate a serialized `OpaqueBoundsManifest` JSON string in pure ES2022. */
export function parseOpaqueBoundsManifest(json: string): OpaqueBoundsManifest {
  if (typeof json !== "string") {
    throw new Error("[atlas] opaqueBoundsManifest: input must be a JSON string");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch (error) {
    throw new Error(
      `[atlas] opaqueBoundsManifest: invalid JSON (${error instanceof Error ? error.message : String(error)})`,
      { cause: error },
    );
  }
  return validateOpaqueBoundsManifest(parsed);
}

/** Prototype-safe O(1) lookup client over a validated `OpaqueBoundsManifest`. */
export function createOpaqueBoundsClient<K extends string = string>(
  manifest: OpaqueBoundsManifest<K>,
): OpaqueBoundsClient<K> {
  const validated = validateOpaqueBoundsManifest(manifest) as unknown as OpaqueBoundsManifest<K>;
  const entries = validated.entries as Readonly<Record<string, OpaqueBounds>>;
  return {
    manifest: validated,
    keys() {
      return validated.order;
    },
    has(id): id is K {
      return hasOwn.call(entries, id);
    },
    find(id) {
      return hasOwn.call(entries, id) ? entries[id] : undefined;
    },
    get(id, context) {
      if (!hasOwn.call(entries, id)) {
        const prefix = context ? `[atlas] ${context}:` : "[atlas]";
        throw new Error(`${prefix} missing opaque bounds for "${id}"`);
      }
      return entries[id]!;
    },
    rect(id) {
      if (!hasOwn.call(entries, id)) return undefined;
      const bounds = entries[id]!;
      return bounds.empty ? null : bounds;
    },
  };
}
