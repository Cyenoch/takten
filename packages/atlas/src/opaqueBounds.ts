import { defineOwn, hasOwnProp } from "./manifest";
import { lexicographicCompare } from "./sort";
import type { AtlasFrameRect, DecodedRgbaImage, OpaqueBounds, OpaqueBoundsManifest } from "./types";

export interface ComputeOpaqueBoundsOptions {
  /** Alpha threshold `0..255`; pixels with `alpha > alphaThreshold` count as opaque (default: `0`). */
  readonly alphaThreshold?: number;
  /** Optional sub-rectangle inside `image` to scan (e.g. a packed frame rect on an atlas page). */
  readonly region?: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  };
  /** Original untrimmed source width in pixels (defaults to `region?.width ?? image.width`). */
  readonly sourceWidth?: number;
  /** Original untrimmed source height in pixels (defaults to `region?.height ?? image.height`). */
  readonly sourceHeight?: number;
  /** X offset of the scanned image/region inside the original untrimmed source image (default: `0`). */
  readonly trimX?: number;
  /** Y offset of the scanned image/region inside the original untrimmed source image (default: `0`). */
  readonly trimY?: number;
  /** Optional context label included in validation error messages (e.g. frame ID or file path). */
  readonly context?: string;
}

function formatErrorPrefix(context?: string): string {
  return context ? `[atlas] opaqueBounds (${context}):` : "[atlas] opaqueBounds:";
}

function assertPositiveInt(value: number, label: string, prefix: string): void {
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${prefix} ${label} must be a positive integer (got ${String(value)})`);
  }
}

function assertNonNegativeInt(value: number, label: string, prefix: string): void {
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`${prefix} ${label} must be a non-negative integer (got ${String(value)})`);
  }
}

export function assertValidAlphaThreshold(threshold: number, context?: string): void {
  if (!Number.isInteger(threshold) || threshold < 0 || threshold > 255) {
    const prefix = formatErrorPrefix(context);
    throw new Error(
      `${prefix} alphaThreshold must be an integer in 0..255 (got ${String(threshold)})`,
    );
  }
}

export function validateRgbaImage(image: DecodedRgbaImage, context?: string): void {
  const prefix = formatErrorPrefix(context);
  if (typeof image !== "object" || image === null) {
    throw new Error(`${prefix} image must be a non-null object`);
  }
  const { width, height, data } = image;
  if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0) {
    throw new Error(
      `${prefix} invalid image dimensions ${String(width)}x${String(height)}: width and height must be positive integers`,
    );
  }
  if (!(data instanceof Uint8Array)) {
    throw new Error(`${prefix} image data must be a Uint8Array`);
  }
  const expectedBytes = width * height * 4;
  if (!Number.isSafeInteger(expectedBytes) || data.length !== expectedBytes) {
    throw new Error(
      `${prefix} RGBA buffer length mismatch for ${width}x${height}: expected ${expectedBytes} bytes, got ${data.length}`,
    );
  }
}

/**
 * Scan straight RGBA pixels (or a sub-region) for the tight bounding box of pixels with
 * `alpha > alphaThreshold`, mapped into the untrimmed source coordinate space
 * `[0..sourceWidth) × [0..sourceHeight)`.
 */
export function computeOpaqueBounds(
  image: DecodedRgbaImage,
  options: ComputeOpaqueBoundsOptions = {},
): OpaqueBounds {
  const { context } = options;
  const prefix = formatErrorPrefix(context);
  validateRgbaImage(image, context);

  const alphaThreshold = options.alphaThreshold ?? 0;
  assertValidAlphaThreshold(alphaThreshold, context);

  const region = options.region;
  const regionX = region ? region.x : 0;
  const regionY = region ? region.y : 0;
  const regionW = region ? region.width : image.width;
  const regionH = region ? region.height : image.height;
  if (region) {
    assertNonNegativeInt(regionX, "region.x", prefix);
    assertNonNegativeInt(regionY, "region.y", prefix);
    assertPositiveInt(regionW, "region.width", prefix);
    assertPositiveInt(regionH, "region.height", prefix);
    if (regionX + regionW > image.width || regionY + regionH > image.height) {
      throw new Error(
        `${prefix} region (${regionX},${regionY} ${regionW}x${regionH}) exceeds image ${image.width}x${image.height}`,
      );
    }
  }

  const trimX = options.trimX ?? 0;
  const trimY = options.trimY ?? 0;
  const sourceWidth = options.sourceWidth ?? regionW;
  const sourceHeight = options.sourceHeight ?? regionH;
  assertNonNegativeInt(trimX, "trimX", prefix);
  assertNonNegativeInt(trimY, "trimY", prefix);
  assertPositiveInt(sourceWidth, "sourceWidth", prefix);
  assertPositiveInt(sourceHeight, "sourceHeight", prefix);
  if (trimX + regionW > sourceWidth || trimY + regionH > sourceHeight) {
    throw new Error(
      `${prefix} trimmed region (${trimX},${trimY} ${regionW}x${regionH}) exceeds source ${sourceWidth}x${sourceHeight}`,
    );
  }

  const { width: imageWidth, data } = image;
  let minX = regionW;
  let minY = regionH;
  let maxX = -1;
  let maxY = -1;

  for (let ly = 0; ly < regionH; ly++) {
    const rowOffset = ((regionY + ly) * imageWidth + regionX) * 4;
    for (let lx = 0; lx < regionW; lx++) {
      if (data[rowOffset + lx * 4 + 3]! > alphaThreshold) {
        if (lx < minX) minX = lx;
        if (lx > maxX) maxX = lx;
        if (ly < minY) minY = ly;
        if (ly > maxY) maxY = ly;
      }
    }
  }

  if (maxX < 0) {
    return {
      x: 0,
      y: 0,
      width: 0,
      height: 0,
      sourceWidth,
      sourceHeight,
      empty: true,
    };
  }

  return {
    x: trimX + minX,
    y: trimY + minY,
    width: maxX - minX + 1,
    height: maxY - minY + 1,
    sourceWidth,
    sourceHeight,
    empty: false,
  };
}

export type FrameOpaqueBoundsSource = Pick<
  AtlasFrameRect,
  "x" | "y" | "width" | "height" | "sourceWidth" | "sourceHeight" | "trimX" | "trimY"
>;

export type SourceTrimSpace = Pick<
  AtlasFrameRect,
  "sourceWidth" | "sourceHeight" | "trimX" | "trimY"
>;

export function assertValidOpaqueBounds(bounds: OpaqueBounds, context?: string): void {
  const prefix = formatErrorPrefix(context);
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
    return;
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
}

export function mapOpaqueBoundsToSource(
  bounds: OpaqueBounds,
  frame: SourceTrimSpace,
  context?: string,
): OpaqueBounds {
  const prefix = formatErrorPrefix(context);
  assertValidOpaqueBounds(bounds, context);
  const { trimX, trimY, sourceWidth, sourceHeight } = frame;
  assertNonNegativeInt(trimX, "trimX", prefix);
  assertNonNegativeInt(trimY, "trimY", prefix);
  assertPositiveInt(sourceWidth, "sourceWidth", prefix);
  assertPositiveInt(sourceHeight, "sourceHeight", prefix);
  if (trimX + bounds.sourceWidth > sourceWidth || trimY + bounds.sourceHeight > sourceHeight) {
    throw new Error(
      `${prefix} trimmed bounds space (${trimX},${trimY} ${bounds.sourceWidth}x${bounds.sourceHeight}) exceeds source ${sourceWidth}x${sourceHeight}`,
    );
  }

  if (bounds.empty) {
    return {
      x: 0,
      y: 0,
      width: 0,
      height: 0,
      sourceWidth,
      sourceHeight,
      empty: true,
    };
  }

  return {
    x: trimX + bounds.x,
    y: trimY + bounds.y,
    width: bounds.width,
    height: bounds.height,
    sourceWidth,
    sourceHeight,
    empty: false,
  };
}

export function computeFrameOpaqueBounds(
  page: DecodedRgbaImage,
  frame: FrameOpaqueBoundsSource,
  options: { readonly alphaThreshold?: number; readonly context?: string } = {},
): OpaqueBounds {
  return computeOpaqueBounds(page, {
    alphaThreshold: options.alphaThreshold,
    context: options.context,
    region: { x: frame.x, y: frame.y, width: frame.width, height: frame.height },
    sourceWidth: frame.sourceWidth,
    sourceHeight: frame.sourceHeight,
    trimX: frame.trimX,
    trimY: frame.trimY,
  });
}

function cloneCanonicalBounds(bounds: OpaqueBounds): OpaqueBounds {
  return {
    x: bounds.x,
    y: bounds.y,
    width: bounds.width,
    height: bounds.height,
    sourceWidth: bounds.sourceWidth,
    sourceHeight: bounds.sourceHeight,
    empty: bounds.empty,
  };
}

function isIterable(value: unknown): value is Iterable<unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { [Symbol.iterator]?: unknown })[Symbol.iterator] === "function"
  );
}

/**
 * Construct a deterministic, prototype-safe `OpaqueBoundsManifest` sorted in lexicographical key order.
 */
export function createOpaqueBoundsManifest(
  input: Readonly<Record<string, OpaqueBounds>> | Iterable<readonly [string, OpaqueBounds]>,
): OpaqueBoundsManifest {
  const collected: [string, OpaqueBounds][] = [];
  const seen = new Set<string>();

  if (isIterable(input)) {
    for (const pair of input) {
      if (!Array.isArray(pair) || pair.length !== 2) {
        throw new Error(
          "[atlas] opaqueBoundsManifest: iterable entries must be [key, bounds] pairs",
        );
      }
      const [key, rawBounds] = pair as [string, OpaqueBounds];
      if (typeof key !== "string" || key.length === 0) {
        throw new Error(
          `[atlas] opaqueBoundsManifest: key must be a non-empty string (got ${String(key)})`,
        );
      }
      if (seen.has(key)) {
        throw new Error(`[atlas] opaqueBoundsManifest: duplicate key "${key}"`);
      }
      seen.add(key);
      assertValidOpaqueBounds(rawBounds, key);
      collected.push([key, cloneCanonicalBounds(rawBounds)]);
    }
  } else if (typeof input === "object" && input !== null && !Array.isArray(input)) {
    for (const key of Object.keys(input)) {
      if (key.length === 0) {
        throw new Error("[atlas] opaqueBoundsManifest: key must be a non-empty string");
      }
      if (!hasOwnProp(input, key)) continue;
      const rawBounds = input[key]!;
      assertValidOpaqueBounds(rawBounds, key);
      collected.push([key, cloneCanonicalBounds(rawBounds)]);
    }
  } else {
    throw new Error(
      "[atlas] opaqueBoundsManifest: input must be a record or [key, bounds] iterable",
    );
  }

  collected.sort((a, b) => lexicographicCompare(a[0], b[0]));

  const order: string[] = [];
  const entries: Record<string, OpaqueBounds> = {};
  for (const [key, bounds] of collected) {
    order.push(key);
    defineOwn(entries, key, bounds);
  }

  return { order, entries };
}

export const EMPTY_OPAQUE_BOUNDS_MANIFEST: OpaqueBoundsManifest = Object.freeze({
  order: Object.freeze([]),
  entries: Object.freeze({}),
});

export interface OpaqueBoundsClient {
  readonly manifest: OpaqueBoundsManifest;
  keys(): readonly string[];
  has(id: string): boolean;
  find(id: string): OpaqueBounds | undefined;
  get(id: string, context?: string): OpaqueBounds;
}

/**
 * Serialize an `OpaqueBoundsManifest` to deterministic canonical JSON with keys sorted in
 * lexicographical order (including numeric-looking keys).
 */
export function serializeOpaqueBoundsManifest(manifest: OpaqueBoundsManifest): string {
  const normalized = createOpaqueBoundsManifest(manifest.entries);
  const entryPairs = normalized.order.map(
    (key) => `${JSON.stringify(key)}:${JSON.stringify(normalized.entries[key]!)}`,
  );
  return `{"order":${JSON.stringify(normalized.order)},"entries":{${entryPairs.join(",")}}}`;
}

/**
 * Parse and validate a serialized `OpaqueBoundsManifest` JSON string.
 */
export function parseOpaqueBoundsManifest(json: string): OpaqueBoundsManifest {
  if (typeof json !== "string") {
    throw new Error("[atlas] opaqueBoundsManifest: input must be a JSON string");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch (error) {
    throw new Error(`[atlas] opaqueBoundsManifest: invalid JSON (${String(error)})`, {
      cause: error,
    });
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("[atlas] opaqueBoundsManifest: root value must be an object");
  }
  const record = parsed as Record<string, unknown>;
  if (
    !hasOwnProp(record, "entries") ||
    typeof record.entries !== "object" ||
    record.entries === null ||
    Array.isArray(record.entries)
  ) {
    throw new Error("[atlas] opaqueBoundsManifest: entries must be an object");
  }
  const rawEntries = record.entries as Record<string, unknown>;
  for (const key of Object.keys(rawEntries)) {
    const rawBounds = rawEntries[key];
    if (typeof rawBounds !== "object" || rawBounds === null || Array.isArray(rawBounds)) {
      throw new Error(`${formatErrorPrefix(key)} bounds must be a non-null object`);
    }
  }
  const normalized = createOpaqueBoundsManifest(
    rawEntries as Readonly<Record<string, OpaqueBounds>>,
  );
  if (!hasOwnProp(record, "order") || !Array.isArray(record.order)) {
    throw new Error("[atlas] opaqueBoundsManifest: order must be an array");
  }
  if (record.order.length !== normalized.order.length) {
    throw new Error(
      `[atlas] opaqueBoundsManifest: order length ${record.order.length} does not match entries count ${normalized.order.length}`,
    );
  }
  for (let i = 0; i < normalized.order.length; i++) {
    if (record.order[i] !== normalized.order[i]) {
      throw new Error(
        `[atlas] opaqueBoundsManifest: order mismatch at index ${i} (expected "${normalized.order[i]}", got ${String(record.order[i])})`,
      );
    }
  }
  return normalized;
}

/**
 * Create a prototype-safe, O(1) lookup client over an `OpaqueBoundsManifest`.
 */
export function createOpaqueBoundsClient(manifest: OpaqueBoundsManifest): OpaqueBoundsClient {
  return {
    manifest,
    keys() {
      return manifest.order;
    },
    has(id) {
      return hasOwnProp(manifest.entries, id);
    },
    find(id) {
      return hasOwnProp(manifest.entries, id) ? manifest.entries[id] : undefined;
    },
    get(id, context) {
      if (!hasOwnProp(manifest.entries, id)) {
        const prefix = context ? `[atlas] ${context}:` : "[atlas]";
        throw new Error(`${prefix} missing opaque bounds for "${id}"`);
      }
      return manifest.entries[id]!;
    },
  };
}
