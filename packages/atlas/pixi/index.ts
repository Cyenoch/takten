import { Assets, Rectangle, Texture } from "pixi.js";

import {
  assertAtlasSeparatorMatch,
  type AtlasClient,
  type AtlasEntryKind,
  type AtlasFrameId,
  type AtlasKey,
  type AtlasManifest,
  type AtlasMember,
  type AtlasSchema,
  type AtlasSchemaOf,
  type AtlasSourceFallback,
  createAtlasClient,
  formatAtlasFrameId,
  hasOwnProp,
  parseAtlasFrameId,
} from "../src/index";

export interface PixiAtlasOptions {
  /**
   * Optional fallback URL table for unbundled environments (e.g. direct `bun test` without `Bun.build`).
   * In compiled builds, `createAtlasPlugin` replaces the manifest module so fallback stays `undefined`.
   */
  readonly fallback?: AtlasSourceFallback;
  /** Custom page loader override (defaults to `Assets.load<Texture>` with resolution alignment). */
  readonly loadPage?: (url: string, resolution: number) => Promise<Texture>;
  /** Custom page unloader override (defaults to `Assets.unload`). */
  readonly unloadPage?: (url: string) => Promise<void>;
}

export interface PixiAtlas<S extends AtlasSchemaOf<S> = AtlasSchema> {
  readonly meta: AtlasClient<S>;
  /** Load one or more atlas keys (deduplicating shared pages and concurrent calls). */
  load(keys: AtlasKey<S> | readonly AtlasKey<S>[]): Promise<void>;
  /** Load all atlas keys declared in the manifest (or fallback). */
  loadAll(): Promise<void>;
  /** Check whether an atlas key is currently loaded and ready for synchronous reads. */
  isLoaded(key: AtlasKey<S>): boolean;
  /** Get a cached Pixi `Texture` by combined ID (`"key/name"` or `"key#index"`). */
  texture(id: AtlasFrameId<S>): Texture;
  /** Get a cached Pixi `Texture` by `(key, member)` with narrowed member types. */
  get<K extends AtlasKey<S>>(key: K, member: AtlasMember<S, K>): Texture;
  /** Get all cached Pixi `Texture`s for an atlas key in canonical sorted order. */
  frames<K extends AtlasKey<S>>(key: K): readonly Texture[];
  /**
   * Unload one or more atlas keys: cancels in-flight loads, destroys sub-Texture wrappers,
   * and unloads underlying page textures only once no other loaded or in-flight key references them.
   */
  unload(keys: AtlasKey<S> | readonly AtlasKey<S>[]): Promise<void>;
}

async function defaultLoadPage(url: string, resolution: number): Promise<Texture> {
  const tex =
    resolution === 1
      ? await Assets.load<Texture>(url)
      : await Assets.load<Texture>({ src: url, data: { resolution } });
  // When an alias was pre-registered via `Assets.add` without `data.resolution` (e.g. Web CDN),
  // Pixi's `Assets.load` skips re-adding `data`; align the loaded source resolution explicitly.
  if (tex?.source && tex.source.resolution !== resolution) {
    tex.source.resolution = resolution;
    tex.update();
  }
  return tex;
}

function defaultUnloadPage(url: string): Promise<void> {
  return Assets.unload(url);
}

/**
 * Draw any Pixi `Texture` (standalone or trimmed/untrimmed atlas sub-texture, any resolution)
 * onto a 2D canvas at its original untrimmed coordinates.
 */
export function drawTextureFrame(
  ctx: CanvasRenderingContext2D,
  texture: Texture,
  dx = 0,
  dy = 0,
  targetWidth?: number,
  targetHeight?: number,
): void {
  const resource = texture.source?.resource as CanvasImageSource | undefined;
  if (!resource) return;
  const res = texture.source.resolution || 1;
  const sx = texture.frame.x * res;
  const sy = texture.frame.y * res;
  const sw = texture.frame.width * res;
  const sh = texture.frame.height * res;
  if (sw <= 0 || sh <= 0) return;
  const origW = texture.orig.width || texture.width || 1;
  const origH = texture.orig.height || texture.height || 1;
  const scaleX = targetWidth !== undefined ? targetWidth / origW : 1;
  const scaleY = targetHeight !== undefined ? targetHeight / origH : 1;
  const tx = (texture.trim ? texture.trim.x : 0) * scaleX;
  const ty = (texture.trim ? texture.trim.y : 0) * scaleY;
  ctx.drawImage(
    resource,
    sx,
    sy,
    sw,
    sh,
    dx + tx,
    dy + ty,
    texture.frame.width * scaleX,
    texture.frame.height * scaleY,
  );
}

/**
 * Create a strongly-typed PixiJS v8 atlas runtime client.
 * Zero extra JSON network requests: slices sub-Textures directly from compiled `AtlasManifest`,
 * with shared-page deduplication, cancellation-safe unload barriers, and partial-failure rollback.
 */
export function createPixiAtlas<S extends AtlasSchemaOf<S> = AtlasSchema>(
  manifest: AtlasManifest,
  options: PixiAtlasOptions = {},
): PixiAtlas<S> {
  const meta = createAtlasClient<S>(manifest);
  const customLoadPage = options.loadPage;
  const loadPageFn = customLoadPage ?? defaultLoadPage;
  const unloadPageFn = options.unloadPage ?? defaultUnloadPage;
  const fallback = options.fallback;

  const pageTextures = new Map<string, Texture>();
  const pageInflight = new Map<string, Promise<Texture>>();
  const pagePendingUnloads = new Map<string, Promise<void>>();

  const loadedKeys = new Set<string>();
  const activeLoads = new Map<string, { readonly gen: number; readonly promise: Promise<void> }>();
  const keyGen = new Map<string, number>();

  /** Per-key sliced sub-textures (destroyed on unload without destroying shared TextureSource). */
  const entryTextures = new Map<string, Map<string, Texture>>();
  /** Fallback source URLs held by each loaded fallback key. */
  const fallbackUrlsByKey = new Map<string, readonly string[]>();

  const currentGen = (key: string): number => keyGen.get(key) ?? 0;
  const bumpGen = (key: string): number => {
    const next = currentGen(key) + 1;
    keyGen.set(key, next);
    return next;
  };

  const getManifestEntry = (key: string) =>
    hasOwnProp(manifest.entries, key) ? manifest.entries[key] : undefined;
  const getFallbackEntry = (key: string) =>
    fallback && hasOwnProp(fallback.entries, key) ? fallback.entries[key] : undefined;

  const computeReferencedPages = (): Set<string> => {
    const used = new Set<string>();
    for (const k of loadedKeys) {
      const entry = getManifestEntry(k);
      if (entry) for (const pageId of entry.pageIds) used.add(pageId);
    }
    for (const k of activeLoads.keys()) {
      const entry = getManifestEntry(k);
      if (entry) for (const pageId of entry.pageIds) used.add(pageId);
    }
    return used;
  };

  const computeReferencedFallbackUrls = (): Set<string> => {
    const used = new Set<string>();
    for (const k of loadedKeys) {
      const urls = fallbackUrlsByKey.get(k);
      if (urls) for (const url of urls) used.add(url);
    }
    for (const k of activeLoads.keys()) {
      const fb = getFallbackEntry(k);
      if (fb) for (const member of fb.order) used.add(fb.urls[member]!);
    }
    return used;
  };

  const releaseUnreferencedPages = async (candidatePageIds: Iterable<string>): Promise<void> => {
    const stillUsed = computeReferencedPages();
    const ops: Promise<void>[] = [];

    for (const pageId of new Set(candidatePageIds)) {
      if (stillUsed.has(pageId)) continue;
      if (pageInflight.has(pageId)) {
        // Wait for the in-flight page load to settle, then re-check whether anything still needs it
        const inflight = pageInflight.get(pageId)!;
        ops.push(
          inflight.then(
            () => releaseUnreferencedPages([pageId]),
            () => {},
          ),
        );
        continue;
      }
      if (!pageTextures.has(pageId)) {
        const pending = pagePendingUnloads.get(pageId);
        if (pending) ops.push(pending);
        continue;
      }
      pageTextures.delete(pageId);
      const pageMeta = hasOwnProp(manifest.pages, pageId) ? manifest.pages[pageId] : undefined;
      if (!pageMeta) continue;
      let rawUnload: Promise<void>;
      try {
        rawUnload = Promise.resolve(unloadPageFn(pageMeta.url));
      } catch (error) {
        rawUnload = Promise.reject(error);
      }
      const unloadPromise = rawUnload.finally(() => {
        if (pagePendingUnloads.get(pageId) === unloadPromise) {
          pagePendingUnloads.delete(pageId);
        }
      });
      pagePendingUnloads.set(pageId, unloadPromise);
      ops.push(unloadPromise);
    }

    if (ops.length > 0) await Promise.all(ops);
  };

  const ensurePage = async (pageId: string, resolution: number): Promise<Texture> => {
    while (pagePendingUnloads.has(pageId)) {
      await pagePendingUnloads.get(pageId);
    }
    const cached = pageTextures.get(pageId);
    if (cached) return cached;
    const inflight = pageInflight.get(pageId);
    if (inflight) return inflight;
    const pageMeta = meta.page(pageId);
    const promise = loadPageFn(pageMeta.url, resolution).then(
      (tex) => {
        if (pageInflight.get(pageId) === promise) pageInflight.delete(pageId);
        pageTextures.set(pageId, tex);
        return tex;
      },
      (error: unknown) => {
        if (pageInflight.get(pageId) === promise) pageInflight.delete(pageId);
        throw error;
      },
    );
    pageInflight.set(pageId, promise);
    return promise;
  };

  const loadSingleKey = (key: string): Promise<void> => {
    if (loadedKeys.has(key)) return Promise.resolve();
    const existing = activeLoads.get(key);
    if (existing) return existing.promise;

    const entry = getManifestEntry(key);
    if (entry) {
      const gen = currentGen(key);
      const promise = (async () => {
        const settled = await Promise.allSettled(
          entry.pageIds.map((pageId) => ensurePage(pageId, entry.resolution)),
        );
        const rejected = settled.find((r): r is PromiseRejectedResult => r.status === "rejected");
        if (rejected) {
          if (activeLoads.get(key)?.gen === gen) activeLoads.delete(key);
          await releaseUnreferencedPages(entry.pageIds);
          throw rejected.reason;
        }
        // If unload(key) ran while pages were loading, abort installation and clean up unused pages
        if (currentGen(key) !== gen) {
          if (activeLoads.get(key)?.gen === gen) activeLoads.delete(key);
          await releaseUnreferencedPages(entry.pageIds);
          return;
        }

        const byMember = new Map<string, Texture>();
        const res = entry.resolution;
        for (const member of entry.order) {
          const rect = entry.frames[member]!;
          const pageTex = pageTextures.get(rect.page)!;
          const frame = new Rectangle(
            rect.x / res,
            rect.y / res,
            rect.width / res,
            rect.height / res,
          );
          const orig = new Rectangle(0, 0, rect.sourceWidth / res, rect.sourceHeight / res);
          const trim = rect.trimmed
            ? new Rectangle(rect.trimX / res, rect.trimY / res, rect.width / res, rect.height / res)
            : undefined;
          byMember.set(
            member,
            new Texture({
              source: pageTex.source,
              frame,
              orig,
              trim,
              label: formatAtlasFrameId(key, member, entry.kind),
            }),
          );
        }
        entryTextures.set(key, byMember);
        loadedKeys.add(key);
        if (activeLoads.get(key)?.gen === gen) activeLoads.delete(key);
      })();
      activeLoads.set(key, { gen, promise });
      return promise;
    }

    const fb = getFallbackEntry(key);
    if (!fb) {
      return Promise.reject(new Error(`[atlas/pixi] unknown atlas key "${key}"`));
    }
    const gen = currentGen(key);
    const promise = (async () => {
      const urls = fb.order.map((member) => fb.urls[member]!);
      let loadedByUrl: Record<string, Texture>;
      try {
        if (customLoadPage) {
          const textures = await Promise.all(urls.map((url) => customLoadPage(url, 1)));
          loadedByUrl = Object.fromEntries(urls.map((url, idx) => [url, textures[idx]!]));
        } else {
          loadedByUrl = await Assets.load<Texture>(urls);
        }
      } catch (error) {
        if (activeLoads.get(key)?.gen === gen) activeLoads.delete(key);
        throw error;
      }
      if (currentGen(key) !== gen) {
        if (activeLoads.get(key)?.gen === gen) activeLoads.delete(key);
        const stillUsed = computeReferencedFallbackUrls();
        await Promise.all(urls.filter((u) => !stillUsed.has(u)).map((u) => unloadPageFn(u)));
        return;
      }
      const byMember = new Map<string, Texture>();
      for (const member of fb.order) {
        const url = fb.urls[member]!;
        const tex =
          loadedByUrl && typeof loadedByUrl === "object"
            ? (loadedByUrl as Record<string, Texture | undefined>)[url]
            : undefined;
        if (!tex) {
          if (activeLoads.get(key)?.gen === gen) activeLoads.delete(key);
          throw new Error(
            `[atlas/pixi] fallback frame "${member}" (${url}) failed to load for atlas "${key}"`,
          );
        }
        byMember.set(member, tex);
      }
      fallbackUrlsByKey.set(key, urls);
      entryTextures.set(key, byMember);
      loadedKeys.add(key);
      if (activeLoads.get(key)?.gen === gen) activeLoads.delete(key);
    })();
    activeLoads.set(key, { gen, promise });
    return promise;
  };

  const getKind = (key: string): AtlasEntryKind => {
    const entry = getManifestEntry(key);
    if (entry) return entry.kind;
    const fb = getFallbackEntry(key);
    if (fb) return fb.kind;
    throw new Error(`[atlas/pixi] unknown atlas key "${key}"`);
  };

  const getOrder = (key: string): readonly string[] => {
    const entry = getManifestEntry(key);
    if (entry) return entry.order;
    const fb = getFallbackEntry(key);
    if (fb) return fb.order;
    throw new Error(`[atlas/pixi] unknown atlas key "${key}"`);
  };

  const readTexture = (key: string, member: string, expectedKind?: AtlasEntryKind): Texture => {
    const actualKind = getKind(key);
    assertAtlasSeparatorMatch(key, member, actualKind, expectedKind, "[atlas/pixi]");
    const byMember = entryTextures.get(key);
    if (!byMember) {
      throw new Error(`[atlas/pixi] atlas "${key}" is not loaded yet; call load("${key}") first`);
    }
    const tex = byMember.get(member);
    if (!tex) {
      throw new Error(`[atlas/pixi] frame "${member}" not found in atlas "${key}"`);
    }
    return tex;
  };

  return {
    meta,
    async load(keys) {
      const list = Array.isArray(keys) ? keys : [keys];
      await Promise.all(list.map((key) => loadSingleKey(key)));
    },
    async loadAll() {
      const keys =
        Object.keys(manifest.entries).length > 0
          ? Object.keys(manifest.entries)
          : Object.keys(fallback?.entries ?? {});
      await Promise.all(keys.map((key) => loadSingleKey(key)));
    },
    isLoaded(key) {
      return loadedKeys.has(key);
    },
    texture(id) {
      const parsed = parseAtlasFrameId(id);
      return readTexture(parsed.key, parsed.member, parsed.kind);
    },
    get(key, member) {
      return readTexture(key, String(member));
    },
    frames(key) {
      const byMember = entryTextures.get(key);
      if (!byMember) {
        throw new Error(`[atlas/pixi] atlas "${key}" is not loaded yet; call load("${key}") first`);
      }
      return getOrder(key).map((member) => byMember.get(member)!);
    },
    async unload(keys) {
      const list = Array.isArray(keys) ? keys : [keys];
      const candidatePages = new Set<string>();
      const candidateFallbackUrls = new Set<string>();
      const canceledPromises: Promise<void>[] = [];

      for (const key of list) {
        // Bump generation and cancel any in-flight load for this key
        bumpGen(key);
        const inflight = activeLoads.get(key);
        if (inflight) {
          activeLoads.delete(key);
          canceledPromises.push(inflight.promise.catch(() => {}));
        }

        const wasLoaded = loadedKeys.delete(key);
        const byMember = entryTextures.get(key);
        entryTextures.delete(key);

        const entry = getManifestEntry(key);
        if (entry) {
          if (byMember) {
            for (const tex of byMember.values()) tex.destroy(false);
          }
          if (wasLoaded || inflight) {
            for (const pageId of entry.pageIds) candidatePages.add(pageId);
          }
        } else {
          const urls = fallbackUrlsByKey.get(key);
          fallbackUrlsByKey.delete(key);
          if (urls) {
            for (const u of urls) candidateFallbackUrls.add(u);
          }
        }
      }

      if (canceledPromises.length > 0) {
        await Promise.all(canceledPromises);
      }

      await releaseUnreferencedPages(candidatePages);

      if (candidateFallbackUrls.size > 0) {
        const stillUsedUrls = computeReferencedFallbackUrls();
        const toUnload = [...candidateFallbackUrls].filter((u) => !stillUsedUrls.has(u));
        await Promise.all(toUnload.map((u) => unloadPageFn(u)));
      }
    },
  };
}
