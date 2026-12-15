/** Brand symbol distinguishing an `atlasFolder(...)` descriptor from a named image map. */
export const ATLAS_FOLDER_BRAND: unique symbol = Symbol.for("@takten/atlas/folder");

export type AtlasOutputFormat = "webp" | "png" | "jpeg" | "avif";
export type AtlasEntryKind = "named" | "sequence";
export type AtlasSortMode = "natural" | "lexicographic";
export type MaxRectsHeuristic = "best-short-side" | "best-area" | "bottom-left";

export type AtlasFrameComparator = (
  a: { readonly name: string; readonly relPath: string },
  b: { readonly name: string; readonly relPath: string },
) => number;

export interface AtlasFolderOptions<M extends AtlasEntryKind = AtlasEntryKind> {
  /** Scan subdirectories recursively (default: true). */
  readonly recursive?: boolean;
  /** Glob pattern(s) relative to the folder to include (e.g. `"explosion-*.webp"`). */
  readonly include?: string | readonly string[];
  /** Glob pattern(s) relative to the folder to exclude. */
  readonly exclude?: string | readonly string[];
  /** Allowed image file extensions, lowercase with leading dot (default: webp/png/jpg/jpeg/avif). */
  readonly extensions?: readonly string[];
  /** Sorting strategy for discovered files (default: `"natural"`). */
  readonly sort?: AtlasSortMode | AtlasFrameComparator;
  /**
   * Naming mode:
   * - `"named"` (default): frame key is relative path without extension (e.g. `"cleaver"`, `"slime/idle"`), accessed as `"key/name"`.
   * - `"sequence"`: sorted frames indexed `0..N-1`, accessed as `"key#0"`, `"key#1"`, ...
   */
  readonly mode?: M;
  /** Optional custom transform from relative path without extension (POSIX `/`) to frame name. */
  readonly nameTransform?: (relPathWithoutExt: string) => string;
}

export interface AtlasFolderSource<
  M extends AtlasEntryKind = AtlasEntryKind,
> extends AtlasFolderOptions<M> {
  readonly [ATLAS_FOLDER_BRAND]: true;
  readonly kind: "folder";
  /** Directory path relative to `rootDir`. */
  readonly dir: string;
}

export type AtlasImagesInput =
  string | AtlasFolderSource | readonly string[] | Readonly<Record<string, string>>;

export interface AtlasPackOptions {
  /** Shared physical sheet group name. Defaults to the entry's own key. */
  readonly group?: string;
  /** Maximum packed page width in pixels (default: 2048). */
  readonly maxWidth?: number;
  /** Maximum packed page height in pixels (default: 2048). */
  readonly maxHeight?: number;
  /** Shorthand setting both `maxWidth` and `maxHeight`. */
  readonly maxSize?: number;
  /** Transparent pixel gap between packed boxes (default: 2). */
  readonly padding?: number;
  /** Edge/corner pixel extrusion around each frame to prevent linear sampling bleed (default: 1). */
  readonly extrude?: number;
  /** Crop fully transparent margins while preserving `sourceWidth`/`sourceHeight`/`trimX`/`trimY` (default: false). */
  readonly trim?: boolean;
  /** Alpha threshold `0..255` at or below which pixels count as transparent when trimming (default: 0). */
  readonly trimThreshold?: number;
  /** Minimum saved transparent border area ratio `0..1` required to apply trimming (default: 0). */
  readonly trimMinSavings?: number;
  /** Force page dimensions to powers of two (default: false). */
  readonly powerOfTwo?: boolean;
  /** Output image format (default: `"webp"`). */
  readonly format?: AtlasOutputFormat;
  /** Encoder quality `1..100` integer for lossy formats (default: 90). */
  readonly quality?: number;
  /** Use lossless compression when supported (webp / avif) (default: false). */
  readonly lossless?: boolean;
  /** Enable 256-color palette quantization for PNG output (PNG-8 with full alpha) (default: false). */
  readonly palette?: boolean;
  /** Floyd-Steinberg dithering level `0..1` for PNG-8 `palette` output (default: sharp's default). */
  readonly dither?: number;
  /** Logical resolution / DPR scale of this atlas (default: 1). */
  readonly resolution?: number;
  /** MaxRects placement heuristic (default: `"best-short-side"`). */
  readonly heuristic?: MaxRectsHeuristic;
}

export interface AtlasEntryObject<
  I extends AtlasImagesInput = AtlasImagesInput,
> extends AtlasPackOptions {
  readonly images: I;
}

export type AtlasEntry = string | readonly string[] | AtlasFolderSource | AtlasEntryObject;

export type AtlasConfig = Readonly<Record<string, AtlasEntry>>;

// ---------------------------------------------------------------------------
// Type-level schema & strongly-typed frame reference derivation
// ---------------------------------------------------------------------------

export type AtlasSchemaEntry =
  | { readonly kind: "named"; readonly keys: string }
  | { readonly kind: "sequence"; readonly indices: number; readonly length: number };

/** Structural schema constraint that accepts both `interface` and `type` declarations. */
export type AtlasSchemaOf<S> = { readonly [K in keyof S]: AtlasSchemaEntry };

export type AtlasSchema = Readonly<Record<string, AtlasSchemaEntry>>;

export type TupleIndex<T extends readonly unknown[]> = number extends T["length"]
  ? number
  : Exclude<keyof T, keyof unknown[]> extends `${infer N extends number}`
    ? N
    : never;

type StringifiedKey<K> = K extends string | number ? `${K}` : never;

type InferFolderModeSchema<M extends AtlasEntryKind> = M extends "sequence"
  ? { readonly kind: "sequence"; readonly indices: number; readonly length: number }
  : M extends "named"
    ? { readonly kind: "named"; readonly keys: string }
    : never;

type InferImagesSchema<I> = I extends readonly unknown[]
  ? {
      readonly kind: "sequence";
      readonly indices: TupleIndex<I>;
      readonly length: I["length"];
    }
  : I extends AtlasFolderSource<infer M>
    ? InferFolderModeSchema<M>
    : I extends string
      ? { readonly kind: "named"; readonly keys: string }
      : I extends Readonly<Record<string, string>>
        ? { readonly kind: "named"; readonly keys: StringifiedKey<keyof I> }
        : never;

type InferEntrySchema<E> = E extends { readonly images: infer I }
  ? InferImagesSchema<I>
  : InferImagesSchema<E>;

/**
 * Derive an `AtlasSchema` directly from a static `defineAtlasConfig(...)` object.
 * Explicit tuple arrays and named maps get exact literal types with zero codegen;
 * folder-based configs should pair with `generateAtlasTypes(...)` for exact file unions.
 */
export type InferAtlasSchema<C extends AtlasConfig> = {
  readonly [K in keyof C & (string | number) as `${K}`]: InferEntrySchema<C[K]>;
};

export type AtlasKey<S extends AtlasSchemaOf<S>> = keyof S & string;

type DistributiveEntryMember<E> = E extends {
  readonly kind: "sequence";
  readonly indices: infer I extends number;
}
  ? I
  : E extends { readonly kind: "named"; readonly keys: infer N extends string }
    ? N
    : never;

type DistributiveEntryFrameId<K extends string, E> = E extends {
  readonly kind: "sequence";
  readonly indices: infer I extends number;
}
  ? `${K}#${I}`
  : E extends { readonly kind: "named"; readonly keys: infer N extends string }
    ? `${K}/${N}`
    : never;

type KeyIfKind<K extends string, E, Target extends AtlasEntryKind> = E extends {
  readonly kind: Target;
}
  ? K
  : never;

export type AtlasSequenceKey<S extends AtlasSchemaOf<S>> = {
  [K in AtlasKey<S>]: KeyIfKind<K, S[K], "sequence">;
}[AtlasKey<S>];

export type AtlasNamedKey<S extends AtlasSchemaOf<S>> = {
  [K in AtlasKey<S>]: KeyIfKind<K, S[K], "named">;
}[AtlasKey<S>];

export type AtlasMember<
  S extends AtlasSchemaOf<S>,
  K extends AtlasKey<S>,
> = DistributiveEntryMember<S[K]>;

/**
 * Combined single-string frame reference:
 * - Named / folder-named entries: `"key/name"` (supports nested folder names like `"enemies/slime/idle"`)
 * - Sequence entries: `"key#index"` (e.g. `"explosion#0"`)
 */
export type AtlasFrameId<S extends AtlasSchemaOf<S>> = {
  [K in AtlasKey<S>]: DistributiveEntryFrameId<K, S[K]>;
}[AtlasKey<S>];

// ---------------------------------------------------------------------------
// Runtime manifest (compiled into bundle, zero build-time dependencies)
// ---------------------------------------------------------------------------

export interface AtlasFrameRect {
  /** Page ID inside `AtlasManifest.pages`. */
  readonly page: string;
  /** X offset in the packed page image (pixels, inside extrude border). */
  readonly x: number;
  /** Y offset in the packed page image (pixels, inside extrude border). */
  readonly y: number;
  /** Packed frame width in pixels. */
  readonly width: number;
  /** Packed frame height in pixels. */
  readonly height: number;
  /** Original untrimmed source width in pixels. */
  readonly sourceWidth: number;
  /** Original untrimmed source height in pixels. */
  readonly sourceHeight: number;
  /** X offset of the trimmed content inside the original source image. */
  readonly trimX: number;
  /** Y offset of the trimmed content inside the original source image. */
  readonly trimY: number;
  /** Whether transparent margins were trimmed. */
  readonly trimmed: boolean;
}

export interface AtlasPageMeta {
  readonly id: string;
  readonly group: string;
  readonly url: string;
  readonly width: number;
  readonly height: number;
}

export interface AtlasEntryMeta {
  readonly key: string;
  readonly kind: AtlasEntryKind;
  readonly group: string;
  readonly resolution: number;
  readonly pageIds: readonly string[];
  readonly order: readonly string[];
  readonly frames: Readonly<Record<string, AtlasFrameRect>>;
}

export interface AtlasManifest {
  readonly pages: Readonly<Record<string, AtlasPageMeta>>;
  readonly entries: Readonly<Record<string, AtlasEntryMeta>>;
}

export interface AtlasResolvedFrame extends AtlasFrameRect {
  readonly id: string;
  readonly key: string;
  readonly member: string;
  readonly pageMeta: AtlasPageMeta;
  readonly resolution: number;
}

/**
 * Tight opaque-pixel bounding box in original untrimmed source image coordinates
 * `[0..sourceWidth) × [0..sourceHeight)`.
 * Fully transparent images use `empty: true` with deterministic zero-area `[0, 0, 0, 0]`.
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
 * Deterministic manifest of opaque bounding boxes keyed by frame ID or logical asset path.
 * `order` preserves canonical lexicographical key order.
 */
export interface OpaqueBoundsManifest {
  readonly order: readonly string[];
  readonly entries: Readonly<Record<string, OpaqueBounds>>;
}

/** Optional unbundled source URL table (e.g. for direct `bun test` without `Bun.build`). */
export interface AtlasSourceFallback {
  readonly entries: Readonly<
    Record<
      string,
      {
        readonly kind: AtlasEntryKind;
        readonly order: readonly string[];
        readonly urls: Readonly<Record<string, string>>;
      }
    >
  >;
}

// ---------------------------------------------------------------------------
// Extensible build-time interfaces (exported only from @takten/atlas/plugin)
// ---------------------------------------------------------------------------

export interface PackInputRect {
  readonly id: string;
  readonly width: number;
  readonly height: number;
}

export interface PackedRectPlacement {
  readonly id: string;
  /** Frame X inside the page (excluding extrude margin). */
  readonly x: number;
  /** Frame Y inside the page (excluding extrude margin). */
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface PackedPageLayout {
  readonly pageIndex: number;
  readonly width: number;
  readonly height: number;
  readonly rects: readonly PackedRectPlacement[];
  /** Ratio `[0, 1]` of packed frame+extrude pixels to total page pixels. */
  readonly occupancy: number;
}

export interface PackerOptions {
  readonly maxWidth: number;
  readonly maxHeight: number;
  readonly padding: number;
  readonly extrude: number;
  readonly powerOfTwo: boolean;
  readonly heuristic: MaxRectsHeuristic;
}

export interface PackingStrategy {
  readonly name: string;
  pack(rects: readonly PackInputRect[], options: PackerOptions): readonly PackedPageLayout[];
}

export interface DecodedRgbaImage {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array;
}

export interface EncodeImageOptions {
  readonly format: AtlasOutputFormat;
  readonly quality: number;
  readonly lossless: boolean;
  readonly palette: boolean;
  readonly dither?: number;
}

export type AtlasFrameTrimOverride =
  | "skip"
  | { readonly x: number; readonly y: number; readonly width: number; readonly height: number };

export interface ImageBackend {
  readonly name: string;
  readonly version: string;
  decode(absPath: string): Promise<DecodedRgbaImage>;
  encode(
    rgba: Uint8Array,
    width: number,
    height: number,
    options: EncodeImageOptions,
  ): Promise<Uint8Array>;
}
