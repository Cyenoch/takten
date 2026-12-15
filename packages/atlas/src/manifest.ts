import type {
  AtlasEntryKind,
  AtlasEntryMeta,
  AtlasFrameId,
  AtlasKey,
  AtlasManifest,
  AtlasMember,
  AtlasPageMeta,
  AtlasResolvedFrame,
  AtlasSchema,
  AtlasSchemaOf,
} from "./types";

/** ES2018-safe own-property lookup (avoids ES2022 `Object.hasOwn` and prototype pollution). */
export function hasOwnProp(obj: object, key: PropertyKey): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

/** Set an own enumerable property safely even for keys like `"__proto__"`. */
export function defineOwn<T>(target: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

export const EMPTY_ATLAS_MANIFEST: AtlasManifest = Object.freeze({
  pages: Object.freeze({}),
  entries: Object.freeze({}),
});

export interface ParsedAtlasFrameId {
  readonly key: string;
  readonly member: string;
  readonly kind: AtlasEntryKind;
}

/**
 * Parse a combined frame ID:
 * - `"weapons/cleaver"` or `"enemies/slime/idle"` → `{ key: "weapons", member: "cleaver", kind: "named" }`
 * - `"explosion#0"` → `{ key: "explosion", member: "0", kind: "sequence" }`
 */
export function parseAtlasFrameId(id: string): ParsedAtlasFrameId {
  const slashIdx = id.indexOf("/");
  const hashIdx = id.indexOf("#");
  if (slashIdx === -1 && hashIdx === -1) {
    throw new Error(
      `[atlas] invalid frame id "${id}": expected "key/name" (named) or "key#index" (sequence)`,
    );
  }
  const useHash = hashIdx !== -1 && (slashIdx === -1 || hashIdx < slashIdx);
  const sepIdx = useHash ? hashIdx : slashIdx;
  const key = id.slice(0, sepIdx);
  const member = id.slice(sepIdx + 1);
  if (!key || !member) {
    throw new Error(`[atlas] invalid frame id "${id}": key and member must both be non-empty`);
  }
  if (useHash && !/^\d+$/.test(member)) {
    throw new Error(
      `[atlas] invalid sequence frame id "${id}": index after "#" must be a non-negative integer`,
    );
  }
  return { key, member, kind: useHash ? "sequence" : "named" };
}

export function formatAtlasFrameId(
  key: string,
  member: string | number,
  kind: AtlasEntryKind,
): string {
  return kind === "sequence" ? `${key}#${member}` : `${key}/${member}`;
}

export function assertAtlasSeparatorMatch(
  key: string,
  member: string,
  actualKind: AtlasEntryKind,
  expectedKind?: AtlasEntryKind,
  prefix = "[atlas]",
): void {
  if (!expectedKind || actualKind === expectedKind) return;
  const hint =
    actualKind === "sequence"
      ? `use "${key}#${member}" for sequence entries`
      : `use "${key}/${member}" for named entries`;
  throw new Error(`${prefix} separator mismatch for "${key}": ${hint}`);
}

export interface AtlasClient<S extends AtlasSchemaOf<S> = AtlasSchema> {
  readonly manifest: AtlasManifest;
  /** List all compiled atlas keys. */
  keys(): readonly AtlasKey<S>[];
  /** List all compiled atlas pages. */
  pages(): readonly AtlasPageMeta[];
  /** Look up page metadata by page ID. */
  page(pageId: string): AtlasPageMeta;
  /** Look up entry metadata by atlas key. */
  entry<K extends AtlasKey<S>>(key: K): AtlasEntryMeta;
  /** Check whether an atlas key is present in the manifest (narrows `key` to `AtlasKey<S>`). */
  hasKey(key: string): key is AtlasKey<S>;
  /** Check whether a frame ID (`"key/name"` or `"key#index"`) exists (narrows to `AtlasFrameId<S>`). */
  has(id: string): id is AtlasFrameId<S>;
  /** Resolve full frame metadata (x, y, width, height, trim, page) by combined ID (`"key/name"` or `"key#index"`). */
  frame(id: AtlasFrameId<S>): AtlasResolvedFrame;
  /** Resolve full frame metadata by `(key, member)` with narrowed member autocomplete. */
  get<K extends AtlasKey<S>>(key: K, member: AtlasMember<S, K>): AtlasResolvedFrame;
  /** Resolve all frames for an atlas key in canonical order. */
  frames<K extends AtlasKey<S>>(key: K): readonly AtlasResolvedFrame[];
}

/**
 * Create a strongly-typed, zero-dependency metadata client over a compiled `AtlasManifest`.
 */
export function createAtlasClient<S extends AtlasSchemaOf<S> = AtlasSchema>(
  manifest: AtlasManifest,
): AtlasClient<S> {
  const getEntry = (key: string): AtlasEntryMeta => {
    if (!hasOwnProp(manifest.entries, key)) {
      throw new Error(`[atlas] unknown atlas key "${key}"`);
    }
    return manifest.entries[key]!;
  };

  const getPage = (pageId: string): AtlasPageMeta => {
    if (!hasOwnProp(manifest.pages, pageId)) {
      throw new Error(`[atlas] unknown page "${pageId}"`);
    }
    return manifest.pages[pageId]!;
  };

  const resolveFrame = (
    key: string,
    member: string,
    expectedKind?: AtlasEntryKind,
  ): AtlasResolvedFrame => {
    const entry = getEntry(key);
    assertAtlasSeparatorMatch(key, member, entry.kind, expectedKind);
    if (!hasOwnProp(entry.frames, member)) {
      throw new Error(
        `[atlas] frame "${member}" not found in atlas "${key}" (available: ${entry.order.length})`,
      );
    }
    const rect = entry.frames[member]!;
    if (!hasOwnProp(manifest.pages, rect.page)) {
      throw new Error(
        `[atlas] missing page "${rect.page}" referenced by "${key}" frame "${member}"`,
      );
    }
    const pageMeta = manifest.pages[rect.page]!;
    return {
      ...rect,
      id: formatAtlasFrameId(key, member, entry.kind),
      key,
      member,
      pageMeta,
      resolution: entry.resolution,
    };
  };

  return {
    manifest,
    keys() {
      return Object.keys(manifest.entries) as AtlasKey<S>[];
    },
    pages() {
      return Object.values(manifest.pages);
    },
    page(pageId) {
      return getPage(pageId);
    },
    entry(key) {
      return getEntry(key);
    },
    hasKey(key): key is AtlasKey<S> {
      return hasOwnProp(manifest.entries, key);
    },
    has(id): id is AtlasFrameId<S> {
      try {
        const parsed = parseAtlasFrameId(id);
        if (!hasOwnProp(manifest.entries, parsed.key)) return false;
        const entry = manifest.entries[parsed.key]!;
        return entry.kind === parsed.kind && hasOwnProp(entry.frames, parsed.member);
      } catch {
        return false;
      }
    },
    frame(id) {
      const parsed = parseAtlasFrameId(id);
      return resolveFrame(parsed.key, parsed.member, parsed.kind);
    },
    get(key, member) {
      return resolveFrame(key, String(member));
    },
    frames(key) {
      const entry = getEntry(key);
      return entry.order.map((member) => resolveFrame(key, member));
    },
  };
}
