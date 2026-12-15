import { mkdir, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";

import { formatExtension } from "./compositor";
import type { AtlasFrameRect, AtlasOutputFormat, OpaqueBounds } from "./types";

const CACHE_SCHEMA_VERSION = "v2";
const VALID_FORMATS = new Set<AtlasOutputFormat>(["webp", "png", "jpeg", "avif"]);

export interface CachedGroupPageMeta {
  readonly pageIndex: number;
  readonly width: number;
  readonly height: number;
  readonly hash: string;
  readonly frameCount: number;
  readonly occupancy: number;
}

export interface CachedGroupEntryMeta {
  readonly key: string;
  readonly order: readonly string[];
  readonly frames: Readonly<
    Record<string, Omit<AtlasFrameRect, "page"> & { readonly pageIndex: number }>
  >;
  readonly opaqueBounds?: Readonly<Record<string, OpaqueBounds>>;
}

export interface CachedGroupRecord {
  readonly version: string;
  readonly format: AtlasOutputFormat;
  readonly pages: readonly CachedGroupPageMeta[];
  readonly entries: readonly CachedGroupEntryMeta[];
}

export interface CachedGroupHit {
  readonly record: CachedGroupRecord;
  readonly pageBytes: readonly Uint8Array[];
}

export function hashBytesHex(bytes: Uint8Array, len = 10): string {
  return new Bun.CryptoHasher("sha256").update(bytes).digest("hex").slice(0, len);
}

export function computeGroupCacheKey(group: string, payload: unknown): string {
  const digest = new Bun.CryptoHasher("sha256")
    .update(CACHE_SCHEMA_VERSION)
    .update("\0")
    .update(JSON.stringify(payload))
    .digest("hex")
    .slice(0, 20);
  const safeGroup = group.replace(/[^a-zA-Z0-9._-]/g, "_");
  return `${safeGroup}-${digest}`;
}

/** Write a file atomically via unique sibling temp file + rename. */
export async function atomicWrite(target: string, data: string | Uint8Array): Promise<void> {
  await mkdir(dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.${crypto.randomUUID()}.part`;
  try {
    await Bun.write(tmp, data);
    await rename(tmp, target);
  } catch (error) {
    await rm(tmp, { force: true });
    throw error;
  }
}

export class AtlasDiskCache {
  constructor(private readonly dir: string) {}

  async read(cacheKey: string): Promise<CachedGroupHit | null> {
    const metaPath = join(this.dir, `${cacheKey}.json`);
    const metaFile = Bun.file(metaPath);
    if (!(await metaFile.exists())) return null;

    let record: CachedGroupRecord;
    try {
      record = (await metaFile.json()) as CachedGroupRecord;
    } catch {
      return null;
    }
    if (
      record.version !== CACHE_SCHEMA_VERSION ||
      !VALID_FORMATS.has(record.format) ||
      !Array.isArray(record.pages) ||
      !Array.isArray(record.entries)
    ) {
      return null;
    }

    const ext = formatExtension(record.format);
    const pageBytes: Uint8Array[] = [];
    for (const page of record.pages) {
      if (
        !page ||
        !Number.isInteger(page.pageIndex) ||
        typeof page.hash !== "string" ||
        page.hash.length === 0
      ) {
        return null;
      }
      const pageFile = Bun.file(join(this.dir, `${cacheKey}-p${page.pageIndex}${ext}`));
      if (!(await pageFile.exists())) return null;
      const bytes = await pageFile.bytes();
      if (bytes.byteLength === 0 || hashBytesHex(bytes, page.hash.length) !== page.hash) {
        return null;
      }
      pageBytes.push(bytes);
    }
    return { record, pageBytes };
  }

  async write(
    cacheKey: string,
    record: Omit<CachedGroupRecord, "version">,
    pageBytes: readonly Uint8Array[],
  ): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    const ext = formatExtension(record.format);
    for (let i = 0; i < record.pages.length; i++) {
      const page = record.pages[i]!;
      const bytes = pageBytes[i]!;
      await atomicWrite(join(this.dir, `${cacheKey}-p${page.pageIndex}${ext}`), bytes);
    }
    const fullRecord: CachedGroupRecord = { version: CACHE_SCHEMA_VERSION, ...record };
    await atomicWrite(join(this.dir, `${cacheKey}.json`), JSON.stringify(fullRecord));
  }
}
