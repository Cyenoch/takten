import { mkdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

import {
  AtlasDiskCache,
  type CachedGroupEntryMeta,
  type CachedGroupPageMeta,
  computeGroupCacheKey,
  hashBytesHex,
} from "./cache";
import {
  composePageRgba,
  type ComposePlacement,
  cropRgba,
  formatContentType,
  formatExtension,
  sharpImageBackend,
  type TrimmedImage,
} from "./compositor";
import type { ResolvedPackOptions } from "./config";
import { defineOwn, formatAtlasFrameId } from "./manifest";
import {
  assertValidAlphaThreshold,
  computeOpaqueBounds,
  createOpaqueBoundsManifest,
} from "./opaqueBounds";
import { maxRectsPacker } from "./packer";
import {
  type ResolvedAtlasEntry,
  type ResolvedAtlasInputFrame,
  scanAtlasConfig,
  type SourceResolverHook,
} from "./scanner";
import { normalizePosixPath } from "./sort";
import { generateAtlasTypes, type GenerateAtlasTypesOptions, syncAtlasTypesFile } from "./typegen";
import type {
  AtlasConfig,
  AtlasEntryMeta,
  AtlasFrameRect,
  AtlasFrameTrimOverride,
  AtlasManifest,
  AtlasOutputFormat,
  AtlasPackOptions,
  AtlasPageMeta,
  DecodedRgbaImage,
  ImageBackend,
  OpaqueBounds,
  OpaqueBoundsManifest,
  PackInputRect,
  PackingStrategy,
} from "./types";

export interface PackedAtlasPage {
  readonly id: string;
  readonly group: string;
  readonly pageIndex: number;
  readonly filename: string;
  /** Logical path relative to public root (POSIX `/`, no leading slash). */
  readonly relPath: string;
  /** Final URL written into `AtlasManifest.pages[id].url`. */
  readonly url: string;
  readonly width: number;
  readonly height: number;
  readonly format: AtlasOutputFormat;
  readonly contentType: string;
  readonly hash: string;
  readonly bytes: Uint8Array;
  readonly frameCount: number;
  readonly occupancy: number;
}

export interface PackAtlasesStats {
  readonly totalEntries: number;
  readonly totalFrames: number;
  readonly totalPages: number;
  readonly cacheHits: number;
  readonly cacheMisses: number;
  readonly averageOccupancy: number;
  readonly durationMs: number;
}

export interface PackOpaqueBoundsOptions {
  /** Alpha threshold `0..255` at or below which pixels count as transparent (default: `0`). */
  readonly alphaThreshold?: number;
}

export interface PackAtlasesResult {
  readonly manifest: AtlasManifest;
  readonly pages: readonly PackedAtlasPage[];
  readonly entries: readonly ResolvedAtlasEntry[];
  /** Canonical logical source relative paths under `rootDir` packed into atlases. */
  readonly consumedSources: ReadonlySet<string>;
  /** Generated `.d.ts` content when `dtsPath` or `typegen` is configured. */
  readonly dts?: string;
  /** Per-frame original-coordinate opaque bounding boxes when `opaqueBounds` is enabled. */
  readonly opaqueBounds?: OpaqueBoundsManifest;
  readonly stats: PackAtlasesStats;
}

export type PageUrlResolverHook = (page: Omit<PackedAtlasPage, "url">) => Promise<string> | string;

export interface PackAtlasesOptions {
  readonly config: AtlasConfig;
  readonly rootDir: string;
  /** Default pack options applied to all entries unless overridden per entry. */
  readonly defaults?: AtlasPackOptions;
  /** Hard pack overrides applied on top of per-entry options (e.g. forcing PNG on WeChat). */
  readonly overrides?: AtlasPackOptions;
  /** URL / relative path prefix for generated atlas pages (default: `"/assets/_atlases"`). */
  readonly publicPrefix?: string;
  /** Optional directory where packed atlas image files are written (`outDir/<relPath>`). */
  readonly outDir?: string;
  /** Disk cache directory (default: `<cwd>/node_modules/.cache/takten-atlas`; pass `null` to disable). */
  readonly cacheDir?: string | null;
  /** Optional `.d.ts` output path to write or update automatically. */
  readonly dtsPath?: string;
  /** Options forwarded to `generateAtlasTypes(...)`. */
  readonly typegen?: GenerateAtlasTypesOptions;
  /** Deduplicate frames with identical physical source hash & trim settings inside a group (default: true). */
  readonly dedupe?: boolean;
  /** Max concurrent image decode operations per group (default: 8). */
  readonly concurrency?: number;
  /** Custom 2D bin packing strategy (default: `maxRectsPacker`). */
  readonly packer?: PackingStrategy;
  /** Custom image decode/encode backend (default: `sharpImageBackend`). */
  readonly backend?: ImageBackend;
  /** Optional hook to resolve/override a source file path before hashing & packing. */
  readonly resolveSource?: SourceResolverHook;
  /** Optional hook to compute the runtime URL for each packed page. */
  readonly resolvePageUrl?: PageUrlResolverHook;
  /** Compute per-frame original-coordinate `OpaqueBoundsManifest` during packing. */
  readonly opaqueBounds?: boolean | PackOpaqueBoundsOptions;
  /** Optional per-frame trim overrides keyed by canonical logical `relPath`. */
  readonly frameTrim?: Readonly<Record<string, AtlasFrameTrimOverride>>;
}

export const GROUP_SHARED_KEYS: readonly (keyof ResolvedPackOptions)[] = [
  "maxWidth",
  "maxHeight",
  "padding",
  "extrude",
  "powerOfTwo",
  "format",
  "quality",
  "lossless",
  "palette",
  "dither",
  "resolution",
  "heuristic",
];

function assertCompatibleGroupOptions(
  group: string,
  entries: readonly ResolvedAtlasEntry[],
): ResolvedPackOptions {
  const first = entries[0]!;
  for (let i = 1; i < entries.length; i++) {
    const other = entries[i]!;
    for (const field of GROUP_SHARED_KEYS) {
      if (first.options[field] !== other.options[field]) {
        throw new Error(
          `[atlas] group "${group}" has conflicting "${field}" between "${first.key}" (${String(first.options[field])}) and "${other.key}" (${String(other.options[field])})`,
        );
      }
    }
  }
  return first.options;
}

async function mapConcurrent<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = Array.from<R>({ length: items.length });
  let next = 0;
  const workerCount = Math.min(Math.max(1, limit), items.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (next < items.length) {
      const idx = next++;
      results[idx] = await fn(items[idx]!);
    }
  });
  await Promise.all(workers);
  return results;
}

async function hashFileSha256(absPath: string): Promise<string> {
  const bytes = await Bun.file(absPath).bytes();
  return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}

/** Write packed atlas page buffers to `<outDir>/<page.relPath>`. */
export async function writeAtlasPages(
  outDir: string,
  pages: readonly PackedAtlasPage[],
): Promise<void> {
  for (const page of pages) {
    const dest = join(outDir, page.relPath);
    await mkdir(dirname(dest), { recursive: true });
    await Bun.write(dest, page.bytes);
  }
}

interface PackGroupResult {
  readonly cacheHit: boolean;
  readonly groupOpts: ResolvedPackOptions;
  readonly pages: readonly CachedGroupPageMeta[];
  readonly entries: readonly CachedGroupEntryMeta[];
  readonly pageBuffers: readonly Uint8Array[];
}

function untrimmedImage(decoded: DecodedRgbaImage): TrimmedImage {
  return {
    width: decoded.width,
    height: decoded.height,
    sourceWidth: decoded.width,
    sourceHeight: decoded.height,
    trimX: 0,
    trimY: 0,
    trimmed: false,
    data: decoded.data,
  };
}

function frameTrimModeKey(
  options: ResolvedPackOptions,
  override: AtlasFrameTrimOverride | undefined,
): string {
  if (!options.trim || override === "skip") return "raw";
  if (override) {
    return `box:${override.x},${override.y},${override.width},${override.height}:m${options.trimMinSavings}`;
  }
  return `t${options.trimThreshold}:m${options.trimMinSavings}`;
}

function prepareFrameImage(
  decoded: DecodedRgbaImage,
  relPath: string,
  options: ResolvedPackOptions,
  override: AtlasFrameTrimOverride | undefined,
): TrimmedImage {
  if (!options.trim || override === "skip") return untrimmedImage(decoded);
  const bounds = override ?? computeTrimBounds(decoded, options.trimThreshold, relPath);
  const candidate = cropRgba(decoded, bounds, relPath);
  const origArea = decoded.width * decoded.height;
  const savedRatio = origArea > 0 ? (origArea - candidate.width * candidate.height) / origArea : 0;
  return candidate.trimmed && savedRatio > options.trimMinSavings
    ? candidate
    : untrimmedImage(decoded);
}

/** Linear filtering across an antialiased edge needs its transparent neighbour inside the quad. */
export function computeTrimBounds(
  image: DecodedRgbaImage,
  alphaThreshold: number,
  context: string,
) {
  const bounds = computeOpaqueBounds(image, { alphaThreshold, context });
  if (bounds.empty) return bounds;
  const { x, y, width, height } = bounds;
  const stride = image.width;
  const soft = (start: number, step: number, count: number) => {
    for (let i = 0; i < count; i++) {
      const alpha = image.data[4 * (start + i * step) + 3]!;
      if (alpha > alphaThreshold && alpha < 255) return true;
    }
    return false;
  };
  const first = y * stride + x;
  const left = x > 0 && soft(first, stride, height) ? x - 1 : x;
  const top = y > 0 && soft(first, 1, width) ? y - 1 : y;
  let right = x + width;
  let bottom = y + height;
  if (right < stride && soft(first + width - 1, stride, height)) right++;
  if (bottom < image.height && soft(first + (height - 1) * stride, 1, width)) bottom++;
  return { ...bounds, x: left, y: top, width: right - left, height: bottom - top };
}

async function packGroup(
  group: string,
  groupEntries: readonly ResolvedAtlasEntry[],
  fileHashes: ReadonlyMap<string, string>,
  deps: {
    readonly packer: PackingStrategy;
    readonly backend: ImageBackend;
    readonly cache: AtlasDiskCache | null;
    readonly dedupe: boolean;
    readonly concurrency: number;
    readonly opaqueBoundsThreshold: number | null;
    readonly frameTrim?: Readonly<Record<string, AtlasFrameTrimOverride>>;
  },
): Promise<PackGroupResult> {
  const { packer, backend, cache, dedupe, concurrency, opaqueBoundsThreshold, frameTrim } = deps;
  const groupOpts = assertCompatibleGroupOptions(group, groupEntries);
  const cacheKey = computeGroupCacheKey(group, {
    packer: packer.name,
    backend: `${backend.name}:${backend.version}`,
    dedupe,
    ...(opaqueBoundsThreshold !== null ? { opaqueBoundsThreshold } : {}),
    groupOpts: {
      maxWidth: groupOpts.maxWidth,
      maxHeight: groupOpts.maxHeight,
      padding: groupOpts.padding,
      extrude: groupOpts.extrude,
      powerOfTwo: groupOpts.powerOfTwo,
      format: groupOpts.format,
      quality: groupOpts.quality,
      lossless: groupOpts.lossless,
      palette: groupOpts.palette,
      ...(groupOpts.dither !== undefined ? { dither: groupOpts.dither } : {}),
      resolution: groupOpts.resolution,
      heuristic: groupOpts.heuristic,
    },
    entries: groupEntries.map((entry) => ({
      key: entry.key,
      kind: entry.kind,
      trim: entry.options.trim,
      trimThreshold: entry.options.trimThreshold,
      trimMinSavings: entry.options.trimMinSavings,
      frames: entry.frames.map((frame) => {
        const override = frameTrim?.[frame.relPath];
        return {
          member: frame.member,
          hash: fileHashes.get(frame.absPath)!,
          ...(override !== undefined ? { trimOverride: override } : {}),
        };
      }),
    })),
  });

  const hit = cache ? await cache.read(cacheKey) : null;
  if (
    hit &&
    (opaqueBoundsThreshold === null ||
      hit.record.entries.every((entry) => entry.opaqueBounds !== undefined))
  ) {
    return {
      cacheHit: true,
      groupOpts,
      pages: hit.record.pages,
      entries: hit.record.entries,
      pageBuffers: hit.pageBytes,
    };
  }

  const groupPaths = [
    ...new Set(groupEntries.flatMap((entry) => entry.frames.map((f) => f.absPath))),
  ].sort();
  const decodedList = await mapConcurrent(groupPaths, concurrency, (absPath) =>
    backend.decode(absPath),
  );
  const decodedByPath = new Map(groupPaths.map((p, idx) => [p, decodedList[idx]!]));

  interface FrameBinding {
    readonly entryKey: string;
    readonly frame: ResolvedAtlasInputFrame;
    readonly rectId: string;
    readonly image: TrimmedImage;
    readonly opaqueBounds?: OpaqueBounds;
  }

  const rectImageMap = new Map<string, TrimmedImage>();
  const boundsByFileHash = new Map<string, OpaqueBounds>();
  const packInputs: PackInputRect[] = [];
  const bindings: FrameBinding[] = [];

  for (const entry of groupEntries) {
    for (const frame of entry.frames) {
      const decoded = decodedByPath.get(frame.absPath)!;
      const fileHash = fileHashes.get(frame.absPath)!;
      let frameBounds: OpaqueBounds | undefined;
      if (opaqueBoundsThreshold !== null) {
        frameBounds = boundsByFileHash.get(fileHash);
        if (!frameBounds) {
          frameBounds = computeOpaqueBounds(decoded, {
            alphaThreshold: opaqueBoundsThreshold,
            context: frame.relPath,
          });
          boundsByFileHash.set(fileHash, frameBounds);
        }
      }
      const override = frameTrim?.[frame.relPath];
      const rectId = dedupe
        ? `${fileHash}:${frameTrimModeKey(entry.options, override)}`
        : `${entry.key}\0${frame.member}`;

      let prepared = rectImageMap.get(rectId);
      if (!prepared) {
        prepared = prepareFrameImage(decoded, frame.relPath, entry.options, override);
        rectImageMap.set(rectId, prepared);
        packInputs.push({ id: rectId, width: prepared.width, height: prepared.height });
      }
      bindings.push({
        entryKey: entry.key,
        frame,
        rectId,
        image: prepared,
        ...(frameBounds !== undefined ? { opaqueBounds: frameBounds } : {}),
      });
    }
  }

  const packedLayouts = packer.pack(packInputs, {
    maxWidth: groupOpts.maxWidth,
    maxHeight: groupOpts.maxHeight,
    padding: groupOpts.padding,
    extrude: groupOpts.extrude,
    powerOfTwo: groupOpts.powerOfTwo,
    heuristic: groupOpts.heuristic,
  });

  const rectPlacement = new Map<
    string,
    { pageIndex: number; x: number; y: number; width: number; height: number }
  >();
  const builtPages: CachedGroupPageMeta[] = [];
  const builtBuffers: Uint8Array[] = [];

  for (const layout of packedLayouts) {
    const placements: ComposePlacement[] = [];
    for (const placed of layout.rects) {
      rectPlacement.set(placed.id, {
        pageIndex: layout.pageIndex,
        x: placed.x,
        y: placed.y,
        width: placed.width,
        height: placed.height,
      });
      const img = rectImageMap.get(placed.id)!;
      placements.push({
        x: placed.x,
        y: placed.y,
        width: img.width,
        height: img.height,
        data: img.data,
      });
    }
    const rgba = composePageRgba(layout.width, layout.height, placements, groupOpts.extrude);
    const encoded = await backend.encode(rgba, layout.width, layout.height, {
      format: groupOpts.format,
      quality: groupOpts.quality,
      lossless: groupOpts.lossless,
      palette: groupOpts.palette,
      ...(groupOpts.dither !== undefined ? { dither: groupOpts.dither } : {}),
    });
    builtBuffers.push(encoded);
    builtPages.push({
      pageIndex: layout.pageIndex,
      width: layout.width,
      height: layout.height,
      hash: hashBytesHex(encoded),
      frameCount: layout.rects.length,
      occupancy: layout.occupancy,
    });
  }

  const entryFramesMap = new Map<
    string,
    Record<string, Omit<AtlasFrameRect, "page"> & { readonly pageIndex: number }>
  >();
  const entryBoundsMap = new Map<string, Record<string, OpaqueBounds>>();
  for (const entry of groupEntries) {
    entryFramesMap.set(entry.key, {});
    if (opaqueBoundsThreshold !== null) entryBoundsMap.set(entry.key, {});
  }
  for (const binding of bindings) {
    const placed = rectPlacement.get(binding.rectId)!;
    defineOwn(entryFramesMap.get(binding.entryKey)!, binding.frame.member, {
      pageIndex: placed.pageIndex,
      x: placed.x,
      y: placed.y,
      width: binding.image.width,
      height: binding.image.height,
      sourceWidth: binding.image.sourceWidth,
      sourceHeight: binding.image.sourceHeight,
      trimX: binding.image.trimX,
      trimY: binding.image.trimY,
      trimmed: binding.image.trimmed,
    });
    if (opaqueBoundsThreshold !== null && binding.opaqueBounds) {
      defineOwn(entryBoundsMap.get(binding.entryKey)!, binding.frame.member, binding.opaqueBounds);
    }
  }

  const builtEntries: CachedGroupEntryMeta[] = groupEntries.map((entry) => ({
    key: entry.key,
    order: entry.frames.map((frame) => frame.member),
    frames: entryFramesMap.get(entry.key)!,
    ...(opaqueBoundsThreshold !== null ? { opaqueBounds: entryBoundsMap.get(entry.key)! } : {}),
  }));

  if (cache) {
    await cache.write(
      cacheKey,
      { format: groupOpts.format, pages: builtPages, entries: builtEntries },
      builtBuffers,
    );
  }

  return {
    cacheHit: false,
    groupOpts,
    pages: builtPages,
    entries: builtEntries,
    pageBuffers: builtBuffers,
  };
}

/**
 * Scan, pack, composite, cache, and produce strongly-typed manifest & page buffers for an `AtlasConfig`.
 */
export async function packAtlases(options: PackAtlasesOptions): Promise<PackAtlasesResult> {
  const started = performance.now();
  const packer = options.packer ?? maxRectsPacker;
  const backend = options.backend ?? sharpImageBackend;
  const dedupe = options.dedupe ?? true;
  const concurrency = options.concurrency ?? 8;
  const opaqueBoundsThreshold = options.opaqueBounds
    ? typeof options.opaqueBounds === "object"
      ? (options.opaqueBounds.alphaThreshold ?? 0)
      : 0
    : null;
  if (opaqueBoundsThreshold !== null) {
    assertValidAlphaThreshold(opaqueBoundsThreshold, "packAtlases");
  }
  const relPrefix = normalizePosixPath(options.publicPrefix ?? "/assets/_atlases");
  const cacheDir =
    options.cacheDir === undefined
      ? resolve(process.cwd(), "node_modules/.cache/takten-atlas")
      : options.cacheDir;
  const cache = cacheDir ? new AtlasDiskCache(cacheDir) : null;

  const scan = await scanAtlasConfig({
    config: options.config,
    rootDir: options.rootDir,
    defaults: options.defaults,
    overrides: options.overrides,
    resolveSource: options.resolveSource,
  });

  const grouped = new Map<string, ResolvedAtlasEntry[]>();
  for (const entry of scan.entries) {
    const list = grouped.get(entry.options.group);
    if (list) list.push(entry);
    else grouped.set(entry.options.group, [entry]);
  }

  const uniquePaths = new Set<string>();
  for (const entry of scan.entries) {
    for (const frame of entry.frames) uniquePaths.add(frame.absPath);
  }
  const pathList = [...uniquePaths].sort();
  const fileHashes = new Map<string, string>();
  const digests = await mapConcurrent(pathList, concurrency, hashFileSha256);
  for (let i = 0; i < pathList.length; i++) {
    fileHashes.set(pathList[i]!, digests[i]!);
  }

  const allPages: PackedAtlasPage[] = [];
  const manifestPages: Record<string, AtlasPageMeta> = {};
  const manifestEntries: Record<string, AtlasEntryMeta> = {};
  const opaqueBoundPairs: [string, OpaqueBounds][] = [];
  let cacheHits = 0;
  let cacheMisses = 0;
  let totalFrames = 0;

  for (const [group, groupEntries] of grouped) {
    const packed = await packGroup(group, groupEntries, fileHashes, {
      packer,
      backend,
      cache,
      dedupe,
      concurrency,
      opaqueBoundsThreshold,
      frameTrim: options.frameTrim,
    });
    if (packed.cacheHit) cacheHits++;
    else cacheMisses++;

    const { groupOpts } = packed;
    const ext = formatExtension(groupOpts.format);
    const contentType = formatContentType(groupOpts.format);
    const pageIdByIndex = new Map<number, string>();

    for (let i = 0; i < packed.pages.length; i++) {
      const pageMeta = packed.pages[i]!;
      const bytes = packed.pageBuffers[i]!;
      const id = `${group}-${pageMeta.pageIndex}`;
      pageIdByIndex.set(pageMeta.pageIndex, id);
      const filename = `${id}.${pageMeta.hash}${ext}`;
      const relPath = relPrefix ? `${relPrefix}/${filename}` : filename;
      const basePage: Omit<PackedAtlasPage, "url"> = {
        id,
        group,
        pageIndex: pageMeta.pageIndex,
        filename,
        relPath,
        width: pageMeta.width,
        height: pageMeta.height,
        format: groupOpts.format,
        contentType,
        hash: pageMeta.hash,
        bytes,
        frameCount: pageMeta.frameCount,
        occupancy: pageMeta.occupancy,
      };
      const url = options.resolvePageUrl ? await options.resolvePageUrl(basePage) : `/${relPath}`;
      const fullPage: PackedAtlasPage = { ...basePage, url };
      allPages.push(fullPage);
      defineOwn(manifestPages, id, {
        id,
        group,
        url,
        width: fullPage.width,
        height: fullPage.height,
      });
    }

    const entryByKey = new Map(groupEntries.map((e) => [e.key, e]));
    for (const cachedEntry of packed.entries) {
      const resolved = entryByKey.get(cachedEntry.key)!;
      const pageIds = new Set<string>();
      const frames: Record<string, AtlasFrameRect> = {};
      for (const member of cachedEntry.order) {
        const raw = cachedEntry.frames[member]!;
        const pageId = pageIdByIndex.get(raw.pageIndex)!;
        pageIds.add(pageId);
        defineOwn(frames, member, {
          page: pageId,
          x: raw.x,
          y: raw.y,
          width: raw.width,
          height: raw.height,
          sourceWidth: raw.sourceWidth,
          sourceHeight: raw.sourceHeight,
          trimX: raw.trimX,
          trimY: raw.trimY,
          trimmed: raw.trimmed,
        });
        if (opaqueBoundsThreshold !== null) {
          opaqueBoundPairs.push([
            formatAtlasFrameId(cachedEntry.key, member, resolved.kind),
            cachedEntry.opaqueBounds![member]!,
          ]);
        }
      }
      totalFrames += cachedEntry.order.length;
      defineOwn(manifestEntries, cachedEntry.key, {
        key: cachedEntry.key,
        kind: resolved.kind,
        group,
        resolution: resolved.options.resolution,
        pageIds: [...pageIds],
        order: cachedEntry.order,
        frames,
      });
    }
  }

  if (options.outDir) {
    await writeAtlasPages(options.outDir, allPages);
  }

  let dts: string | undefined;
  if (options.dtsPath || options.typegen) {
    dts = generateAtlasTypes(scan.entries, options.typegen);
    if (options.dtsPath) {
      await syncAtlasTypesFile(options.dtsPath, dts);
    }
  }

  const averageOccupancy =
    allPages.length === 0 ? 0 : allPages.reduce((sum, p) => sum + p.occupancy, 0) / allPages.length;

  return {
    manifest: { pages: manifestPages, entries: manifestEntries },
    pages: allPages,
    entries: scan.entries,
    consumedSources: scan.consumedSources,
    ...(dts !== undefined ? { dts } : {}),
    ...(opaqueBoundsThreshold !== null
      ? { opaqueBounds: createOpaqueBoundsManifest(opaqueBoundPairs) }
      : {}),
    stats: {
      totalEntries: scan.entries.length,
      totalFrames,
      totalPages: allPages.length,
      cacheHits,
      cacheMisses,
      averageOccupancy,
      durationMs: Math.round((performance.now() - started) * 10) / 10,
    },
  };
}
