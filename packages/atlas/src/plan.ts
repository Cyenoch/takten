import {
  GROUP_SHARED_KEYS,
  packAtlases,
  type PackAtlasesOptions,
  type PackAtlasesResult,
} from "./build";
import { normalizeAtlasEntry } from "./config";
import { createAtlasClient, parseAtlasFrameId } from "./manifest";
import { lexicographicCompare } from "./sort";
import type { AtlasConfig, AtlasFrameId, AtlasSchema } from "./types";

export interface AtlasUsage {
  /** Each sequence is one unbroken span in recorded submission order. */
  readonly sequences: readonly (readonly AtlasFrameId<AtlasSchema>[])[];
  readonly residentBytes: number;
  /** Entries that unload independently need different residency keys. */
  readonly entries: Readonly<
    Record<
      string,
      {
        readonly residency: string;
        readonly filter: "nearest" | "linear";
        readonly colorSpace: "srgb" | "linear";
      }
    >
  >;
}

export interface AtlasReplay {
  readonly draws: number;
  readonly uploadBytes: number;
}

function describe(packed: PackAtlasesResult, usage: AtlasUsage) {
  const atlas = createAtlasClient(packed.manifest);
  let transitions = 0;
  for (const sequence of usage.sequences) {
    let previous: string | undefined;
    for (const id of sequence) {
      const { page } = atlas.frame(id);
      if (previous !== undefined && previous !== page) transitions++;
      previous = page;
    }
  }
  const pages = packed.pages.map(({ id, width, height, bytes }) => ({
    id,
    width,
    height,
    residentBytes: width * height * 4,
    encodedBytes: bytes.byteLength,
  }));
  return {
    transitions,
    pages,
    residentBytes: pages.reduce((sum, page) => sum + page.residentBytes, 0),
  };
}

/** Preview in memory. Only the caller decides whether to publish the returned revision. */
export async function planAtlasGroups(
  options: Omit<PackAtlasesOptions, "outDir" | "dtsPath" | "typegen">,
  usage: AtlasUsage,
  replay?: (packed: PackAtlasesResult) => Promise<AtlasReplay>,
) {
  if (!Number.isSafeInteger(usage.residentBytes) || usage.residentBytes <= 0)
    throw new Error("[atlas] residentBytes must be a positive integer");
  if (options.overrides?.group !== undefined)
    throw new Error("[atlas] a forced group prevents measured grouping");
  const preview = { ...options, outDir: undefined, dtsPath: undefined, typegen: undefined };
  const original = await packAtlases(preview);
  const before = describe(original, usage);
  const entries = new Map(original.entries.map((entry) => [entry.key, entry]));
  const groups = new Map<string, string>();
  const owners = new Map<string, string>();
  function barrier(a: string, b: string) {
    const left = usage.entries[a]!;
    const right = usage.entries[b]!;
    if (left.residency !== right.residency) return "residency";
    if (left.filter !== right.filter) return "filter";
    if (left.colorSpace !== right.colorSpace) return "colorSpace";
    return GROUP_SHARED_KEYS.find(
      (field) => entries.get(a)!.options[field] !== entries.get(b)!.options[field],
    );
  }
  for (const {
    key,
    options: { group },
  } of original.entries) {
    if (!usage.entries[key]?.residency) throw new Error(`[atlas] missing residency for "${key}"`);
    const owner = owners.get(group);
    if (owner && barrier(owner, key))
      throw new Error(`[atlas] group "${group}" violates ${barrier(owner, key)} for "${key}"`);
    owners.set(group, key);
    groups.set(key, group);
  }
  const links = new Map<string, { a: string; b: string; frequency: number }>();
  for (const sequence of usage.sequences) {
    let previous: string | undefined;
    for (const id of sequence) {
      const { key } = parseAtlasFrameId(id);
      if (previous && previous !== key) {
        const a = previous < key ? previous : key;
        const b = previous < key ? key : previous;
        const pair = a + "/" + b;
        const link = links.get(pair) ?? { a, b, frequency: 0 };
        link.frequency++;
        links.set(pair, link);
      }
      previous = key;
    }
  }

  let config: AtlasConfig = options.config;
  let packed = original;
  let after = before;
  const decisions = [];
  const byFrequency = [...links.values()].sort(
    (x, y) =>
      y.frequency - x.frequency || lexicographicCompare(x.a, y.a) || lexicographicCompare(x.b, y.b),
  );
  for (const link of byFrequency) {
    const { a, b } = link;
    const keep = groups.get(a)!;
    const merge = groups.get(b)!;
    if (keep === merge) continue;
    const reason = barrier(a, b);
    if (reason) {
      decisions.push({ ...link, reason });
      continue;
    }
    const candidate = { ...config };
    for (const [key, group] of groups) {
      if (group !== merge) continue;
      const entry = normalizeAtlasEntry(key, config[key]!, options.defaults, options.overrides);
      candidate[key] = { images: entry.images, ...entry.options, group: keep };
    }
    const proposal = await packAtlases({ ...preview, config: candidate });
    const cost = describe(proposal, usage);
    if (cost.residentBytes > usage.residentBytes || cost.transitions >= after.transitions) {
      decisions.push({
        ...link,
        reason: cost.residentBytes > usage.residentBytes ? "budget" : "page boundary",
      });
      continue;
    }
    for (const [key, group] of groups) if (group === merge) groups.set(key, keep);
    decisions.push({ ...link, reason: "joined" });
    packed = proposal;
    config = candidate;
    after = cost;
  }
  if (after.residentBytes > usage.residentBytes)
    throw new Error(
      `[atlas] best plan uses ${after.residentBytes} bytes, budget ${usage.residentBytes}`,
    );
  return {
    config,
    packed,
    decisions,
    before: { ...before, measured: await replay?.(original) },
    after: { ...after, measured: await replay?.(packed) },
  };
}
