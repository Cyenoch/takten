import {
  ATLAS_FOLDER_BRAND,
  type AtlasConfig,
  type AtlasEntry,
  type AtlasEntryKind,
  type AtlasFolderOptions,
  type AtlasFolderSource,
  type AtlasImagesInput,
  type AtlasOutputFormat,
  type AtlasPackOptions,
  type MaxRectsHeuristic,
} from "./types";

export const DEFAULT_IMAGE_EXTENSIONS: readonly string[] = [
  ".webp",
  ".png",
  ".jpg",
  ".jpeg",
  ".avif",
];

/** Maximum allowed packed page dimension (guards GPU limits & integer overflow). */
export const MAX_ATLAS_DIMENSION = 16384;

const FORBIDDEN_KEY_CHARS_RE = /[/#\\?&%\0\s]/;

export interface ResolvedPackOptions {
  readonly group: string;
  readonly maxWidth: number;
  readonly maxHeight: number;
  readonly padding: number;
  readonly extrude: number;
  readonly trim: boolean;
  readonly trimThreshold: number;
  readonly trimMinSavings: number;
  readonly powerOfTwo: boolean;
  readonly format: AtlasOutputFormat;
  readonly quality: number;
  readonly lossless: boolean;
  readonly palette: boolean;
  readonly dither?: number;
  readonly resolution: number;
  readonly heuristic: MaxRectsHeuristic;
}

export const DEFAULT_PACK_OPTIONS: Omit<ResolvedPackOptions, "group"> = {
  maxWidth: 2048,
  maxHeight: 2048,
  padding: 2,
  extrude: 1,
  trim: false,
  trimThreshold: 0,
  trimMinSavings: 0,
  powerOfTwo: false,
  format: "webp",
  quality: 90,
  lossless: false,
  palette: false,
  resolution: 1,
  heuristic: "best-short-side",
};

/**
 * Declare a strongly-typed atlas configuration. Preserves exact literal types
 * for keys, tuple lengths, named maps, and `atlasFolder(..., { mode })`.
 */
export function defineAtlasConfig<const T extends AtlasConfig>(config: T): T {
  for (const key of Object.keys(config)) {
    assertValidAtlasKey(key);
  }
  return config;
}

/**
 * Declare a directory-backed atlas source with optional filtering, sorting, and mode.
 * Unambiguously tagged so it never collides with a named `Record<string, string>` image map.
 */
export function atlasFolder<const M extends AtlasEntryKind = "named">(
  dir: string,
  options?: AtlasFolderOptions<M>,
): AtlasFolderSource<M> {
  if (dir.trim().length === 0) {
    throw new Error("[atlas] folder path must be a non-empty string");
  }
  return {
    [ATLAS_FOLDER_BRAND]: true,
    kind: "folder",
    dir,
    ...options,
  };
}

export function isAtlasFolderSource(value: unknown): value is AtlasFolderSource {
  return (
    typeof value === "object" &&
    value !== null &&
    ATLAS_FOLDER_BRAND in value &&
    (value as AtlasFolderSource)[ATLAS_FOLDER_BRAND] === true
  );
}

export function assertValidAtlasKey(key: string): void {
  if (key.length === 0 || key === "." || key === "..") {
    throw new Error(`[atlas] invalid atlas key "${key}": must be non-empty and not "." or ".."`);
  }
  if (FORBIDDEN_KEY_CHARS_RE.test(key)) {
    throw new Error(
      `[atlas] invalid atlas key "${key}": keys must not contain "/", "#", "\\", "?", "&", "%", null byte, or whitespace`,
    );
  }
}

export interface NormalizedAtlasEntry {
  readonly key: string;
  readonly images: AtlasImagesInput;
  readonly options: ResolvedPackOptions;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function normalizeAtlasEntry(
  key: string,
  entry: AtlasEntry,
  defaults?: AtlasPackOptions,
  overrides?: AtlasPackOptions,
): NormalizedAtlasEntry {
  assertValidAtlasKey(key);
  let images: AtlasImagesInput;
  let local: AtlasPackOptions = {};

  if (typeof entry === "string" || Array.isArray(entry) || isAtlasFolderSource(entry)) {
    images = entry as AtlasImagesInput;
  } else if (isPlainRecord(entry) && "images" in entry && entry.images !== undefined) {
    const rawImages = entry.images;
    if (
      typeof rawImages !== "string" &&
      !Array.isArray(rawImages) &&
      !isAtlasFolderSource(rawImages) &&
      !isPlainRecord(rawImages)
    ) {
      throw new Error(
        `[atlas] "${key}": entry.images must be a folder path, atlasFolder(), string[], or named image map`,
      );
    }
    images = rawImages as AtlasImagesInput;
    local = entry as AtlasPackOptions;
  } else {
    throw new Error(
      `[atlas] "${key}": invalid entry (expected folder string, atlasFolder(), string[], or { images: ... })`,
    );
  }

  const merged = { ...DEFAULT_PACK_OPTIONS, ...defaults, ...local, ...overrides };
  const maxWidth =
    overrides?.maxWidth ??
    overrides?.maxSize ??
    local.maxWidth ??
    local.maxSize ??
    defaults?.maxWidth ??
    defaults?.maxSize ??
    DEFAULT_PACK_OPTIONS.maxWidth;
  const maxHeight =
    overrides?.maxHeight ??
    overrides?.maxSize ??
    local.maxHeight ??
    local.maxSize ??
    defaults?.maxHeight ??
    defaults?.maxSize ??
    DEFAULT_PACK_OPTIONS.maxHeight;
  const group = merged.group ?? key;
  assertValidAtlasKey(group);

  if (
    !Number.isInteger(maxWidth) ||
    maxWidth < 16 ||
    maxWidth > MAX_ATLAS_DIMENSION ||
    !Number.isInteger(maxHeight) ||
    maxHeight < 16 ||
    maxHeight > MAX_ATLAS_DIMENSION
  ) {
    throw new Error(
      `[atlas] "${key}": maxWidth/maxHeight must be integers in 16..${MAX_ATLAS_DIMENSION} (got ${maxWidth}x${maxHeight})`,
    );
  }
  if (!Number.isInteger(merged.padding) || merged.padding < 0) {
    throw new Error(`[atlas] "${key}": padding must be a non-negative integer`);
  }
  if (!Number.isInteger(merged.extrude) || merged.extrude < 0) {
    throw new Error(`[atlas] "${key}": extrude must be a non-negative integer`);
  }
  if (
    !Number.isInteger(merged.trimThreshold) ||
    merged.trimThreshold < 0 ||
    merged.trimThreshold > 255
  ) {
    throw new Error(`[atlas] "${key}": trimThreshold must be an integer in 0..255`);
  }
  if (
    !Number.isFinite(merged.trimMinSavings) ||
    merged.trimMinSavings < 0 ||
    merged.trimMinSavings > 1
  ) {
    throw new Error(`[atlas] "${key}": trimMinSavings must be a finite number in 0..1`);
  }
  if (!Number.isFinite(merged.resolution) || merged.resolution <= 0) {
    throw new Error(`[atlas] "${key}": resolution must be a positive finite number`);
  }
  if (!Number.isInteger(merged.quality) || merged.quality < 1 || merged.quality > 100) {
    throw new Error(`[atlas] "${key}": quality must be an integer in 1..100`);
  }
  if (
    merged.dither !== undefined &&
    (!Number.isFinite(merged.dither) || merged.dither < 0 || merged.dither > 1)
  ) {
    throw new Error(`[atlas] "${key}": dither must be a finite number in 0..1`);
  }

  return {
    key,
    images,
    options: {
      group,
      maxWidth,
      maxHeight,
      padding: merged.padding,
      extrude: merged.extrude,
      trim: merged.trim,
      trimThreshold: merged.trimThreshold,
      trimMinSavings: merged.trimMinSavings,
      powerOfTwo: merged.powerOfTwo,
      format: merged.format,
      quality: merged.quality,
      lossless: merged.lossless,
      palette: merged.palette,
      ...(merged.dither !== undefined ? { dither: merged.dither } : {}),
      resolution: merged.resolution,
      heuristic: merged.heuristic,
    },
  };
}
