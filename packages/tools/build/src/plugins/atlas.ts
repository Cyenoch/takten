import { join, posix } from "node:path";
import { materialTextureKind, splitReference } from "@takten/assets";
import {
  assertValidOpaqueBounds,
  atomicWrite,
  computeGroupCacheKey,
  computeOpaqueBounds,
  computeTrimBounds,
  createOpaqueBoundsManifest,
  EMPTY_OPAQUE_BOUNDS_MANIFEST,
  formatAtlasFrameId,
  hashBytesHex,
  packAtlases,
  sharpImageBackend,
  type AtlasFrameTrimOverride,
  type OpaqueBounds,
  type OpaqueBoundsManifest,
} from "@takten/atlas/plugin";
import type { SceneData } from "@takten/scene";
import { definePlugin, matchesAny, platformOf, type Project } from "@takten/tools-host";
import { Effect, Layer, Schema } from "effect";
import sharp, { type Metadata } from "sharp";

import {
  AssetsServiceKey,
  scanAssets,
  type Asset,
  type AssetTarget,
  type CombinedAssets,
} from "../assets";
import { BuildServiceKey } from "../build";
import { resolveAssetsForTarget } from "../overrides";

const IMAGE = /\.(?:png|jpe?g|webp|avif)$/i;
const atlasImage = (asset: Asset) => IMAGE.test(asset.path) && !materialTextureKind(asset.path);
const OPAQUE_BOUNDS_CACHE_VERSION = "v1";
const OPAQUE_BOUNDS_CONCURRENCY = 8;

const nonEmpty = Schema.String.check(Schema.isMinLength(1));
const alphaThreshold = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 255 }));
const trimMinRatio = Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 1 }));
const opaqueBoundsStruct = Schema.Struct({
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(true))),
  alphaThreshold: Schema.optionalKey(alphaThreshold),
});
const opaqueBoundsField = Schema.Union([Schema.Boolean, opaqueBoundsStruct]);
const trimStruct = Schema.Struct({
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(true))),
  alphaThreshold: Schema.optionalKey(alphaThreshold),
  /** Minimum transparent border area fraction `0..1` required to trim (default: 0.1). */
  minTransparentRatio: Schema.optionalKey(trimMinRatio),
  /** Glob patterns of asset paths excluded from trimming while still packed into the atlas. */
  exclude: Schema.Array(nonEmpty).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
});
const trimField = Schema.Union([Schema.Boolean, trimStruct]);

/** Transparent pixels on a side, so sprites at the edge of a page do not pick up their neighbours. */
const packing = {
  padding: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 64 })),
  extrude: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 16 })),
  /** Longest side of a page. 4096 is the most that every phone supports. */
  maxSize: Schema.Int.check(Schema.isBetween({ minimum: 64, maximum: 4096 })),
};

const group = Schema.Struct({
  include: Schema.Array(nonEmpty).check(Schema.isMinLength(1)),
  exclude: Schema.Array(nonEmpty).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
  padding: Schema.optionalKey(packing.padding),
  extrude: Schema.optionalKey(packing.extrude),
  maxSize: Schema.optionalKey(packing.maxSize),
  opaqueBounds: Schema.optionalKey(opaqueBoundsField),
  trim: Schema.optionalKey(trimField),
});

/** Lossless unless `quality` is set. JPEG has no transparency, which the gaps between images need. */
const webPage = Schema.Struct({
  type: Schema.Literals(["webp", "avif", "png"]).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed("webp" as const)),
  ),
  quality: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))),
});
/** `palette` reduces a page to 256 colours; `quality` and `dither` tune PNG-8 palette quantization. */
const miniGamePage = Schema.Struct({
  type: Schema.Literal("png").pipe(Schema.withDecodingDefaultKey(Effect.succeed("png" as const))),
  palette: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
  quality: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))),
  dither: Schema.optionalKey(Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 }))),
});

export const name = "atlas";

export const Config = Schema.Struct({
  /** Images of one group share pages. An image belongs to the first group that includes it. */
  groups: Schema.Record(
    Schema.String.check(Schema.isPattern(/^[\w-]+$/, { message: "use letters, digits, - and _" })),
    group,
  ).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed({ main: { include: ["**/*"], exclude: [] } })),
  ),
  /** Images with a longer side stay files of their own. */
  maxImageSize: Schema.Int.check(Schema.isGreaterThan(0)).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(512)),
  ),
  padding: packing.padding.pipe(Schema.withDecodingDefaultKey(Effect.succeed(2))),
  extrude: packing.extrude.pipe(Schema.withDecodingDefaultKey(Effect.succeed(1))),
  maxSize: packing.maxSize.pipe(Schema.withDecodingDefaultKey(Effect.succeed(2048))),
  opaqueBounds: opaqueBoundsField.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
  trim: trimField.pipe(Schema.withDecodingDefaultKey(Effect.succeed(true))),
  formats: Schema.Struct({
    web: webPage.pipe(Schema.withDecodingDefaultKey(Effect.succeed({}))),
    wechat: miniGamePage.pipe(Schema.withDecodingDefaultKey(Effect.succeed({}))),
    douyin: miniGamePage.pipe(Schema.withDecodingDefaultKey(Effect.succeed({}))),
    native: webPage.pipe(Schema.withDecodingDefaultKey(Effect.succeed({}))),
  }).pipe(Schema.withDecodingDefaultKey(Effect.succeed({}))),
});

type AtlasConfig = Schema.Schema.Type<typeof Config>;
type Group = AtlasConfig["groups"][string];
type OpaqueBoundsOption = AtlasConfig["opaqueBounds"];
type TrimOption = AtlasConfig["trim"];

interface ResolvedOpaqueBounds {
  readonly enabled: boolean;
  readonly alphaThreshold: number;
}

interface ResolvedTrim {
  readonly enabled: boolean;
  readonly alphaThreshold: number;
  readonly minTransparentRatio: number;
  readonly exclude: readonly string[];
}

function resolveOpaqueBounds(
  top: OpaqueBoundsOption,
  groupOverride?: OpaqueBoundsOption,
): ResolvedOpaqueBounds {
  const topEnabled = typeof top === "boolean" ? top : top.enabled;
  const topThreshold = typeof top === "boolean" ? 0 : (top.alphaThreshold ?? 0);
  if (groupOverride === undefined) {
    return { enabled: topEnabled, alphaThreshold: topThreshold };
  }
  if (typeof groupOverride === "boolean") {
    return { enabled: groupOverride, alphaThreshold: topThreshold };
  }
  return {
    enabled: groupOverride.enabled,
    alphaThreshold: groupOverride.alphaThreshold ?? topThreshold,
  };
}

function resolveTrim(top: TrimOption, groupOverride?: TrimOption): ResolvedTrim {
  const base: ResolvedTrim =
    typeof top === "boolean"
      ? { enabled: top, alphaThreshold: 0, minTransparentRatio: 0.1, exclude: [] }
      : {
          enabled: top.enabled,
          alphaThreshold: top.alphaThreshold ?? 0,
          minTransparentRatio: top.minTransparentRatio ?? 0.1,
          exclude: top.exclude,
        };
  if (groupOverride === undefined) return base;
  if (typeof groupOverride === "boolean") {
    return { ...base, enabled: groupOverride };
  }
  return {
    enabled: groupOverride.enabled,
    alphaThreshold: groupOverride.alphaThreshold ?? base.alphaThreshold,
    minTransparentRatio: groupOverride.minTransparentRatio ?? base.minTransparentRatio,
    exclude: [...base.exclude, ...groupOverride.exclude],
  };
}

function hasOpaqueBoundsEnabled(config: AtlasConfig): boolean {
  return Object.values(config.groups).some(
    (g) => resolveOpaqueBounds(config.opaqueBounds, g.opaqueBounds).enabled,
  );
}

async function longestSide({ file }: Asset): Promise<number> {
  let image: Metadata;
  try {
    image = await sharp(file).metadata();
  } catch (cause) {
    throw new Error(`[atlas] cannot read ${file}: ${(cause as Error).message}`, { cause });
  }
  if ((image.orientation ?? 1) !== 1) {
    throw new Error(
      `[atlas] ${file} is stored rotated (EXIF); save it upright or exclude it from the atlas`,
    );
  }
  return Math.max(image.width, image.height);
}

/** `groups` with the images of each, without empty ones. */
async function assign(
  assets: readonly Asset[],
  config: AtlasConfig,
): Promise<{ key: string; group: Group; assets: Asset[] }[]> {
  const assigned = Object.entries(config.groups).map(([key, g]) => ({
    key,
    group: g,
    assets: [] as Asset[],
  }));
  for (const asset of assets.filter(atlasImage)) {
    const home = assigned.find(
      ({ group: g }) => matchesAny(g.include, asset.path) && !matchesAny(g.exclude, asset.path),
    );
    if (!home) continue;
    const side = await longestSide(asset);
    if (side > config.maxImageSize) continue;
    const { extrude = config.extrude, maxSize = config.maxSize } = home.group;
    if (side + 2 * extrude > maxSize) {
      throw new Error(
        `[atlas] ${asset.file} is ${side} px long and does not fit a page of group "${home.key}", which has ${maxSize} px; raise its maxSize or lower maxImageSize`,
      );
    }
    home.assets.push(asset);
  }
  return assigned.filter((entry) => entry.assets.length > 0);
}

async function mapConcurrent<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = Array.from<R>({ length: items.length });
  let next = 0;
  const workerCount = Math.min(Math.max(1, limit), items.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (next < items.length) {
        const idx = next++;
        results[idx] = await fn(items[idx]!);
      }
    }),
  );
  return results;
}

async function readCachedItemBounds(
  cacheFile: string,
  context: string,
): Promise<OpaqueBounds | null> {
  const file = Bun.file(cacheFile);
  if (!(await file.exists())) return null;
  try {
    const parsed = (await file.json()) as {
      readonly version?: unknown;
      readonly bounds?: OpaqueBounds;
    };
    if (parsed.version !== OPAQUE_BOUNDS_CACHE_VERSION || parsed.bounds === undefined) return null;
    assertValidOpaqueBounds(parsed.bounds, context);
    return parsed.bounds;
  } catch {
    return null;
  }
}

async function computeProjectOpaqueBounds(
  project: Project,
  target: AssetTarget,
  config: AtlasConfig,
): Promise<OpaqueBoundsManifest> {
  if (!hasOpaqueBoundsEnabled(config)) return EMPTY_OPAQUE_BOUNDS_MANIFEST;
  const baseAssets = scanAssets(project);
  const effectiveAssets =
    target === "dev" ? baseAssets : resolveAssetsForTarget(project, target, baseAssets);
  const groups = await assign(effectiveAssets, config);
  const targets: { readonly asset: Asset; readonly alphaThreshold: number }[] = [];
  for (const item of groups) {
    const resolved = resolveOpaqueBounds(config.opaqueBounds, item.group.opaqueBounds);
    if (!resolved.enabled) continue;
    for (const asset of item.assets) {
      targets.push({ asset, alphaThreshold: resolved.alphaThreshold });
    }
  }
  if (targets.length === 0) return EMPTY_OPAQUE_BOUNDS_MANIFEST;

  const cacheDir = join(project.root, ".takten/cache/atlas");
  const backendId = `${sharpImageBackend.name}:${sharpImageBackend.version}`;
  const pairs = await mapConcurrent(
    targets,
    OPAQUE_BOUNDS_CONCURRENCY,
    async ({ asset, alphaThreshold: threshold }) => {
      const bytes = await Bun.file(asset.file).bytes();
      const fileHash = hashBytesHex(bytes, 64);
      const cacheKey = computeGroupCacheKey("ob-item", {
        version: OPAQUE_BOUNDS_CACHE_VERSION,
        backend: backendId,
        alphaThreshold: threshold,
        fileHash,
      });
      const cacheFile = join(cacheDir, `${cacheKey}.json`);
      const cached = await readCachedItemBounds(cacheFile, asset.path);
      if (cached) return [asset.path, cached] as const;

      const decoded = await sharpImageBackend.decode(asset.file);
      const bounds = computeOpaqueBounds(decoded, {
        alphaThreshold: threshold,
        context: asset.path,
      });
      await atomicWrite(
        cacheFile,
        JSON.stringify({ version: OPAQUE_BOUNDS_CACHE_VERSION, bounds }),
      );
      return [asset.path, bounds] as const;
    },
  );

  return createOpaqueBoundsManifest(pairs);
}

function generateAtlasModule(manifest: OpaqueBoundsManifest): string {
  const keyType =
    manifest.order.length === 0
      ? "never"
      : `\n${manifest.order.map((key) => `  | ${JSON.stringify(key)}`).join("\n")}`;
  const manifestLiteral =
    manifest.order.length === 0
      ? "{\n  order: [],\n  entries: {},\n}"
      : JSON.stringify(manifest, null, 2);

  return `// Generated by @takten/build/atlas; do not edit.
import {
  createOpaqueBoundsClient,
  type OpaqueBounds,
  type OpaqueBoundsClient,
  type OpaqueBoundsManifest,
} from "@takten/build/runtime";

export type { OpaqueBounds, OpaqueBoundsClient, OpaqueBoundsManifest };

export type AtlasOpaqueBoundsKey =${keyType.startsWith("\n") ? "" : " "}${keyType};

export const opaqueBoundsManifest: OpaqueBoundsManifest<AtlasOpaqueBoundsKey> = ${manifestLiteral};

export const opaqueBounds: OpaqueBoundsClient<AtlasOpaqueBoundsKey> =
  /*#__PURE__*/ createOpaqueBoundsClient(opaqueBoundsManifest);

export function findOpaqueBounds(
  path: AtlasOpaqueBoundsKey | (string & {}),
): OpaqueBounds | undefined {
  return opaqueBounds.find(path);
}

export function getOpaqueBounds(
  path: AtlasOpaqueBoundsKey | (string & {}),
  context?: string,
): OpaqueBounds {
  return opaqueBounds.get(path, context);
}

export function findOpaqueBoundsRect(
  path: AtlasOpaqueBoundsKey | (string & {}),
): OpaqueBounds | null | undefined {
  return opaqueBounds.rect(path);
}
`;
}

const UV_TEXTURE_COMPONENTS = new Set([
  "Polygon2D",
  "Line2D",
  "Primitive2D",
  "Mesh2D",
  "InstancedMesh2D",
  "SkinnedMesh2D",
  "PointLight2D",
]);

const XYWH_REF_RE = /([^\s"'`,]+)#xywh=\d+,\d+,\d+,\d+/g;
const BMFONT_PAGE_RE = /(?:^[^\S\r\n]*|<)page\b([^>\r\n]*)/gm;
const BMFONT_FILE_RE = /\bfile=(?:"([^"]*)"|'([^']*)'|([^\s/>]+))/;

function resolveRelativeAssetPath(fromAssetPath: string, rawRef: string): string | undefined {
  const { file } = splitReference(rawRef.trim());
  if (!file) return undefined;
  if (file.startsWith("/")) return posix.normalize(file.slice(1));
  const dir = posix.dirname(fromAssetPath);
  return posix.normalize(dir === "." ? file : `${dir}/${file}`);
}

function collectBmFontPageRefs(text: string, requireCharsArray: boolean): string[] {
  const trimmed = text.trimStart();
  if (trimmed.startsWith("{")) {
    const parsed = JSON.parse(trimmed) as { readonly pages?: unknown; readonly chars?: unknown };
    if (!Array.isArray(parsed?.pages)) return [];
    if (requireCharsArray && !Array.isArray(parsed.chars)) return [];
    const pages: string[] = [];
    for (const p of parsed.pages) {
      if (typeof p === "string") pages.push(p);
      else if (
        typeof p === "object" &&
        p !== null &&
        typeof (p as { file?: unknown }).file === "string"
      ) {
        pages.push((p as { file: string }).file);
      }
    }
    return pages;
  }
  if (requireCharsArray) return [];
  const pages: string[] = [];
  BMFONT_PAGE_RE.lastIndex = 0;
  for (const match of text.matchAll(BMFONT_PAGE_RE)) {
    const fileMatch = BMFONT_FILE_RE.exec(match[1] ?? "");
    const ref = fileMatch?.[1] ?? fileMatch?.[2] ?? fileMatch?.[3];
    if (ref) pages.push(ref);
  }
  return pages;
}
const NORMAL_SUFFIXES = ["_n", "-n", "_normal", "-normal"] as const;

function asAssetRef(value: unknown): string | undefined {
  if (typeof value === "string") return value.length > 0 ? value : undefined;
  if (typeof value === "object" && value !== null && "path" in value) {
    const path = (value as { readonly path?: unknown }).path;
    return typeof path === "string" && path.length > 0 ? path : undefined;
  }
  return undefined;
}

function collectRefsWithXywh(value: unknown, excluded: Set<string>): void {
  const direct = asAssetRef(value);
  if (direct !== undefined) {
    const { file, fragment } = splitReference(direct);
    if (fragment?.startsWith("xywh=") && file.length > 0) excluded.add(file);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectRefsWithXywh(item, excluded);
    return;
  }
  if (typeof value === "object" && value !== null) {
    for (const v of Object.values(value)) collectRefsWithXywh(v, excluded);
  }
}

function scanComponentMap(
  components: Readonly<Record<string, unknown>>,
  excluded: Set<string>,
  pairs: [string, string][],
): void {
  const excludeField = (compName: string, field: string) => {
    const comp = components[compName];
    if (typeof comp !== "object" || comp === null) return;
    const ref = asAssetRef((comp as Record<string, unknown>)[field]);
    if (ref !== undefined) excluded.add(splitReference(ref).file);
  };

  collectRefsWithXywh(components, excluded);
  if ("NineSlice" in components || "TilingSprite" in components) {
    excludeField("Sprite", "texture");
  }
  excludeField("ColorAdjust", "lut");
  excludeField("Material", "map");
  excludeField("PostShader", "map");
  for (const name of UV_TEXTURE_COMPONENTS) {
    excludeField(name, "texture");
  }

  const spriteComp = components.Sprite;
  const normalComp = components.SpriteNormal;
  if (typeof normalComp === "object" && normalComp !== null) {
    const normalRef = asAssetRef((normalComp as Record<string, unknown>).texture);
    const diffuseRef =
      typeof spriteComp === "object" && spriteComp !== null
        ? asAssetRef((spriteComp as Record<string, unknown>).texture)
        : undefined;
    if (normalRef && diffuseRef) {
      pairs.push([splitReference(diffuseRef).file, splitReference(normalRef).file]);
    } else if (normalRef) {
      excluded.add(splitReference(normalRef).file);
    }
  }
}

async function collectTrimConstraints(
  assets: readonly Asset[],
  project: Project,
  scenes?: Readonly<Record<string, SceneData>>,
): Promise<{ readonly excluded: Set<string>; readonly pairs: readonly [string, string][] }> {
  const excluded = new Set<string>();
  const pairs: [string, string][] = [];

  if (scenes) {
    for (const scene of Object.values(scenes)) {
      for (const entity of [...scene.entities, ...(scene.presentation?.entities ?? [])]) {
        scanComponentMap(entity.components, excluded, pairs);
      }
    }
  } else {
    const docPaths = [
      ...new Bun.Glob("**/*.{scene,prefab}").scanSync({ cwd: project.root, onlyFiles: true }),
    ].filter((p) => !/(?:^|\/)(?:node_modules|dist|\.takten)\//.test(p));
    for (const rel of docPaths) {
      try {
        const parsed = (await Bun.file(join(project.root, rel)).json()) as {
          readonly entities?: Record<string, Record<string, unknown>>;
        };
        if (!parsed.entities || typeof parsed.entities !== "object") continue;
        for (const entity of Object.values(parsed.entities)) {
          if (typeof entity !== "object" || entity === null) continue;
          scanComponentMap(entity, excluded, pairs);
          const overrides = (
            entity as { readonly overrides?: Record<string, Record<string, unknown>> }
          ).overrides;
          if (overrides && typeof overrides === "object") {
            for (const sub of Object.values(overrides)) {
              if (typeof sub === "object" && sub !== null) scanComponentMap(sub, excluded, pairs);
            }
          }
        }
      } catch {
        // Invalid scenes are reported by sceneCompiler; ignore here.
      }
    }
  }

  for (const asset of assets) {
    if (asset.path.endsWith(".tileset.json")) {
      try {
        const tileset = (await Bun.file(asset.file).json()) as {
          readonly sources?: Record<
            string,
            { readonly texture?: unknown; readonly normal?: unknown }
          >;
        };
        for (const source of Object.values(tileset.sources ?? {})) {
          if (typeof source?.texture === "string" && source.texture.length > 0) {
            excluded.add(splitReference(source.texture).file);
          }
          if (typeof source?.normal === "string" && source.normal.length > 0) {
            excluded.add(splitReference(source.normal).file);
          }
        }
      } catch {
        // Invalid tilesets are reported by checkData.
      }
      continue;
    }
    if (asset.path.endsWith(".skin.json") || asset.path.endsWith(".skins.json")) {
      try {
        const text = await Bun.file(asset.file).text();
        const parsed = JSON.parse(text) as unknown;
        const collectSkinTextures = (v: unknown): void => {
          if (Array.isArray(v)) {
            v.forEach(collectSkinTextures);
          } else if (typeof v === "object" && v !== null) {
            for (const [k, val] of Object.entries(v)) {
              if (k === "texture" && typeof val === "string" && val.length > 0) {
                excluded.add(splitReference(val).file);
              } else {
                collectSkinTextures(val);
              }
            }
          }
        };
        collectSkinTextures(parsed);
      } catch {
        // Invalid skin files are reported by animation compiler.
      }
      continue;
    }
    if (
      asset.path.endsWith(".fnt") ||
      asset.path.endsWith(".json") ||
      asset.path.endsWith(".csv")
    ) {
      try {
        const text = await Bun.file(asset.file).text();
        if (asset.path.endsWith(".fnt") || asset.path.endsWith(".json")) {
          try {
            const pageRefs = collectBmFontPageRefs(text, asset.path.endsWith(".json"));
            for (const ref of pageRefs) {
              const resolved = resolveRelativeAssetPath(asset.path, ref);
              if (resolved) excluded.add(resolved);
            }
          } catch {
            // Non-JSON or malformed font descriptors fall through cleanly.
          }
        }
        if (!asset.path.endsWith(".fnt")) {
          for (const match of text.matchAll(XYWH_REF_RE)) {
            if (match[1]) excluded.add(match[1]);
          }
        }
      } catch {
        // Unreadable data files are reported elsewhere.
      }
    }
  }

  const imagePaths = new Set(assets.filter(atlasImage).map((a) => a.path));
  for (const path of imagePaths) {
    const dot = path.lastIndexOf(".");
    if (dot <= 0) continue;
    const stem = path.slice(0, dot);
    const ext = path.slice(dot);
    for (const suffix of NORMAL_SUFFIXES) {
      if (!stem.endsWith(suffix)) continue;
      const base = `${stem.slice(0, -suffix.length)}${ext}`;
      if (imagePaths.has(base)) pairs.push([base, path]);
    }
  }

  return { excluded, pairs };
}

async function buildFrameTrimOverrides(
  groups: readonly { readonly key: string; readonly group: Group; readonly assets: Asset[] }[],
  config: AtlasConfig,
  fileByPath: ReadonlyMap<string, string>,
  excluded: ReadonlySet<string>,
  pairs: readonly [string, string][],
): Promise<Record<string, AtlasFrameTrimOverride>> {
  const trimByPath = new Map<string, ResolvedTrim>();
  for (const { group: g, assets: groupAssets } of groups) {
    const resolved = resolveTrim(config.trim, g.trim);
    for (const asset of groupAssets) {
      trimByPath.set(asset.path, resolved);
    }
  }

  const overrides: Record<string, AtlasFrameTrimOverride> = {};
  for (const [path, trim] of trimByPath) {
    if (excluded.has(path) || (trim.exclude.length > 0 && matchesAny(trim.exclude, path))) {
      overrides[path] = "skip";
    }
  }

  if (pairs.length === 0) return overrides;

  const adj = new Map<string, Set<string>>();
  for (const [a, b] of pairs) {
    if (a === b) continue;
    let sa = adj.get(a);
    if (!sa) adj.set(a, (sa = new Set()));
    sa.add(b);
    let sb = adj.get(b);
    if (!sb) adj.set(b, (sb = new Set()));
    sb.add(a);
  }

  const visited = new Set<string>();
  for (const start of adj.keys()) {
    if (visited.has(start)) continue;
    const component: string[] = [];
    const queue = [start];
    visited.add(start);
    while (queue.length > 0) {
      const cur = queue.shift()!;
      component.push(cur);
      for (const next of adj.get(cur) ?? []) {
        if (!visited.has(next)) {
          visited.add(next);
          queue.push(next);
        }
      }
    }

    const canTrimAll = component.every((path) => {
      const trim = trimByPath.get(path);
      return trim !== undefined && trim.enabled && overrides[path] !== "skip";
    });
    if (!canTrimAll) {
      for (const path of component) {
        if (trimByPath.has(path)) overrides[path] = "skip";
      }
      continue;
    }

    const alphaThreshold = Math.min(...component.map((p) => trimByPath.get(p)!.alphaThreshold));
    const minRatio = Math.max(...component.map((p) => trimByPath.get(p)!.minTransparentRatio));
    const boundsList = await mapConcurrent(component, OPAQUE_BOUNDS_CONCURRENCY, async (path) => {
      const decoded = await sharpImageBackend.decode(fileByPath.get(path)!);
      return computeTrimBounds(decoded, alphaThreshold, path);
    });

    const first = boundsList[0]!;
    const sameSize = boundsList.every(
      (b) => b.sourceWidth === first.sourceWidth && b.sourceHeight === first.sourceHeight,
    );
    const allEmpty = boundsList.every((b) => b.empty);
    const anyEmpty = boundsList.some((b) => b.empty);
    if (!sameSize || (anyEmpty && !allEmpty)) {
      for (const path of component) overrides[path] = "skip";
      continue;
    }
    const origArea = first.sourceWidth * first.sourceHeight;
    if (allEmpty) {
      // Keep pairs raw when shrinking to 1x1 does not strictly clear minRatio.
      const savedEmpty = origArea > 0 ? (origArea - 1) / origArea : 0;
      if (savedEmpty <= minRatio) {
        for (const path of component) overrides[path] = "skip";
      }
      continue;
    }

    let ux0 = first.sourceWidth;
    let uy0 = first.sourceHeight;
    let ux1 = 0;
    let uy1 = 0;
    for (const b of boundsList) {
      if (b.x < ux0) ux0 = b.x;
      if (b.y < uy0) uy0 = b.y;
      if (b.x + b.width > ux1) ux1 = b.x + b.width;
      if (b.y + b.height > uy1) uy1 = b.y + b.height;
    }
    const uw = ux1 - ux0;
    const uh = uy1 - uy0;
    const saved = origArea > 0 ? (origArea - uw * uh) / origArea : 0;
    const decision: AtlasFrameTrimOverride =
      saved > minRatio ? { x: ux0, y: uy0, width: uw, height: uh } : "skip";
    for (const path of component) {
      overrides[path] = decision;
    }
  }

  return overrides;
}

/**
 * Packs images into pages. Games keep loading `texture("hero.png")`; the build tells the texture loader which
 * part of which page that is. Transparent margins exceeding the threshold are trimmed safely.
 */
export const atlasPlugin = definePlugin({
  name,
  Config,
  requires: [AssetsServiceKey, BuildServiceKey],
  layer: (config) =>
    Layer.effectDiscard(
      Effect.gen(function* () {
        const assetsService = yield* AssetsServiceKey;
        const buildService = yield* BuildServiceKey;
        const anyOpaqueBounds = hasOpaqueBoundsEnabled(config);

        yield* buildService.module(
          "atlas",
          {
            inputs: anyOpaqueBounds ? ["code", "assetPaths", "assetContent"] : ["code"],
            async source(project, context) {
              const assetTarget =
                context?.target === undefined || context.target === "dev"
                  ? "dev"
                  : platformOf(context.target);
              const manifest = await computeProjectOpaqueBounds(project, assetTarget, config);
              return generateAtlasModule(manifest);
            },
          },
          name,
        );

        yield* assetsService.combine(
          "atlas",
          async (assets, { project, target, scenes }): Promise<CombinedAssets> => {
            const groups = await assign(assets, config);
            if (groups.length === 0) return { files: [], regions: {} };
            const format = config.formats[target];
            const fileByPath = new Map(assets.map((asset) => [asset.path, asset.file]));
            const { excluded, pairs } = await collectTrimConstraints(assets, project, scenes);
            const frameTrim = await buildFrameTrimOverrides(
              groups,
              config,
              fileByPath,
              excluded,
              pairs,
            );

            const buckets = new Map<
              string,
              {
                readonly opaqueBounds: false | { readonly alphaThreshold: number };
                readonly entries: typeof groups;
              }
            >();
            for (const item of groups) {
              const resolved = resolveOpaqueBounds(config.opaqueBounds, item.group.opaqueBounds);
              const bucketKey = resolved.enabled ? `on:${resolved.alphaThreshold}` : "off";
              const existing = buckets.get(bucketKey);
              if (existing) {
                existing.entries.push(item);
              } else {
                buckets.set(bucketKey, {
                  opaqueBounds: resolved.enabled
                    ? { alphaThreshold: resolved.alphaThreshold }
                    : false,
                  entries: [item],
                });
              }
            }

            const files: { readonly path: string; readonly content: Blob }[] = [];
            const regions: Record<string, CombinedAssets["regions"][string]> = {};
            const opaqueBounds: Record<string, OpaqueBounds> = {};
            let hasPackedOpaqueBounds = false;

            for (const bucket of buckets.values()) {
              const packed = await packAtlases({
                rootDir: project.assetsDir,
                cacheDir: join(project.root, ".takten/cache/atlas"),
                publicPrefix: "atlas",
                opaqueBounds: bucket.opaqueBounds,
                frameTrim,
                resolveSource: (relPath) =>
                  fileByPath.get(relPath) ?? join(project.assetsDir, relPath),
                config: Object.fromEntries(
                  bucket.entries.map(({ key, group: g, assets: groupAssets }) => {
                    const trim = resolveTrim(config.trim, g.trim);
                    return [
                      key,
                      {
                        images: groupAssets.map((a) => a.path),
                        padding: g.padding ?? config.padding,
                        extrude: g.extrude ?? config.extrude,
                        maxSize: g.maxSize ?? config.maxSize,
                        trim: trim.enabled,
                        trimThreshold: trim.alphaThreshold,
                        trimMinSavings: trim.minTransparentRatio,
                      },
                    ];
                  }),
                ),
                overrides: {
                  format: format.type,
                  ...("palette" in format
                    ? {
                        palette: format.palette,
                        ...(format.quality !== undefined ? { quality: format.quality } : {}),
                        ...(format.dither !== undefined ? { dither: format.dither } : {}),
                      }
                    : { lossless: format.quality === undefined, quality: format.quality ?? 100 }),
                },
              });
              // The build adds content hashes itself where they are wanted.
              const nameOf = new Map(
                packed.pages.map((page) => [page.id, `atlas/${page.id}.${page.format}`]),
              );
              for (const page of packed.pages) {
                files.push({
                  path: nameOf.get(page.id) ?? page.relPath,
                  content: new Blob([new Uint8Array(page.bytes)]),
                });
              }
              for (const { key, kind, frames } of packed.entries) {
                for (const { relPath, member } of frames) {
                  const rect = packed.manifest.entries[key]?.frames[member];
                  const page = rect && nameOf.get(rect.page);
                  if (!rect || !page) throw new Error(`[atlas] the packer lost ${relPath}`);
                  const { x, y, width, height, sourceWidth, sourceHeight, trimX, trimY, trimmed } =
                    rect;
                  regions[relPath] = trimmed
                    ? {
                        page,
                        x,
                        y,
                        width,
                        height,
                        trimX,
                        trimY,
                        origWidth: sourceWidth,
                        origHeight: sourceHeight,
                      }
                    : { page, x, y, width, height };
                  if (packed.opaqueBounds) {
                    hasPackedOpaqueBounds = true;
                    const frameId = formatAtlasFrameId(key, member, kind);
                    const bounds = packed.opaqueBounds.entries[frameId];
                    if (!bounds) {
                      throw new Error(`[atlas] missing opaqueBounds for "${relPath}" (${frameId})`);
                    }
                    Object.defineProperty(opaqueBounds, relPath, {
                      value: bounds,
                      enumerable: true,
                      writable: true,
                      configurable: true,
                    });
                  }
                }
              }
            }

            return {
              files,
              regions,
              ...(hasPackedOpaqueBounds ? { opaqueBounds } : {}),
            };
          },
          name,
        );
      }),
    ),
});

export default atlasPlugin;
