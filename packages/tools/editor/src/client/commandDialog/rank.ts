import {
  prepareFuzzyCandidate,
  scorePreparedFuzzyText,
  tokenizeFuzzyQuery,
  type FuzzyQueryToken,
  type PreparedFuzzyCandidate,
} from "../../ui/fuzzyMatch";
import { compareAscii } from "../code/searchModel";
import { lookupBuiltinAliases } from "./aliases";
import type { FrecencyStore } from "./frecency";
import { parseCommandQuery, type ParsedCommandQuery } from "./query";
import { toCommandRankContext } from "./store";
import type {
  CommandDialogMode,
  CommandDialogState,
  CommandDomain,
  CommandItem,
  CommandItemAction,
  CommandPageKind,
  CommandScope,
  CommandScopeSource,
  CommandSection,
  RankedCommandItem,
} from "./types";

export const RECENT_SECTION_ID = "__recent__";
export const RECENT_SECTION_TITLE = "Recent & Common";
export const MAX_RECENT_ITEMS = 5;
export const MAX_TOTAL_VISIBLE_ROWS = 80;

const ALL_SCOPE_DOMAIN_CAPS: Readonly<Record<CommandDomain, number>> = {
  tab: 8,
  panel: 8,
  command: 8,
  scene: 8,
  prefab: 8,
  entity: 10,
  asset: 10,
  codeFile: 10,
  codeSymbol: 8,
  diagnostic: 6,
  table: 6,
  i18n: 6,
};

const DOMAIN_DEFAULT_SCOPES: Readonly<Record<CommandDomain, readonly CommandScope[]>> = {
  tab: ["all", "commands", "code"],
  panel: ["all", "commands"],
  command: ["all", "commands"],
  scene: ["all", "scenes"],
  prefab: ["all", "scenes"],
  entity: ["all", "entities"],
  asset: ["all", "assets"],
  codeFile: ["all", "code"],
  codeSymbol: ["all", "code"],
  diagnostic: ["all", "data"],
  table: ["all", "data"],
  i18n: ["all", "data"],
};

const DOMAIN_PRIORITY: Readonly<Record<CommandDomain, number>> = {
  tab: 500,
  panel: 420,
  command: 400,
  scene: 340,
  prefab: 320,
  entity: 280,
  codeFile: 260,
  codeSymbol: 240,
  asset: 220,
  diagnostic: 200,
  table: 160,
  i18n: 140,
};

interface PreparedCommandIndex {
  readonly title: PreparedFuzzyCandidate;
  readonly path: PreparedFuzzyCandidate | null;
  readonly keywords: PreparedFuzzyCandidate | null;
  readonly keywordsText: string;
  combined: PreparedFuzzyCandidate | null;
}

const preparedIndexCache = new WeakMap<CommandItem, PreparedCommandIndex>();

function appendPart(acc: string, part: string | undefined): string {
  if (part === undefined || part.length === 0) return acc;
  return acc.length === 0 ? part : `${acc} ${part}`;
}

function getPreparedIndex(item: CommandItem): PreparedCommandIndex {
  const cached = preparedIndexCache.get(item);
  if (cached) return cached;

  const aliases = lookupBuiltinAliases(item.id, item.aliasKey);
  let keywordsText = appendPart("", item.subtitle);
  keywordsText = appendPart(keywordsText, item.keywords);
  keywordsText = appendPart(keywordsText, aliases);
  keywordsText = appendPart(keywordsText, item.id);

  const entry: PreparedCommandIndex = {
    title: prepareFuzzyCandidate(item.title),
    path: item.path !== undefined ? prepareFuzzyCandidate(item.path) : null,
    keywords: keywordsText.length > 0 ? prepareFuzzyCandidate(keywordsText) : null,
    keywordsText,
    combined: null,
  };
  preparedIndexCache.set(item, entry);
  return entry;
}

function getCombinedCandidate(
  item: CommandItem,
  index: PreparedCommandIndex,
): PreparedFuzzyCandidate {
  if (index.combined !== null) return index.combined;
  let combinedText = appendPart("", item.title);
  combinedText = appendPart(combinedText, item.path);
  combinedText = appendPart(combinedText, index.keywordsText);
  const prepared = prepareFuzzyCandidate(combinedText);
  index.combined = prepared;
  return prepared;
}

function testNeedsStateless(pattern: RegExp, query: string): boolean {
  if (pattern.global || pattern.sticky) {
    // Strip only `g` so `y` stays anchored at index 0 with fresh `lastIndex = 0`.
    const flags = pattern.global ? pattern.flags.replace(/g/g, "") : pattern.flags;
    return new RegExp(pattern.source, flags).test(query);
  }
  return pattern.test(query);
}

/** Returns true when a destructive item's `needs` pattern is not satisfied by `query`. */
export function isCommandItemRisky(item: CommandItem, query: string): boolean {
  return item.needs !== undefined && !testNeedsStateless(item.needs, query);
}

/** Returns true when the concrete executed action requires confirmation/navigation for `query`. */
export function isCommandActionRisky(
  item: CommandItem,
  action: CommandItemAction | undefined,
  query: string,
  includeItemNeeds = true,
): boolean {
  const needs = action?.needs ?? (includeItemNeeds ? item.needs : undefined);
  return needs !== undefined && !testNeedsStateless(needs, query);
}

/** Guards activation of disabled or `needs`-protected items against accidental Enter. */
export function canActivateCommandItem(
  item: CommandItem,
  query: string,
  manuallySelected: boolean,
): boolean {
  if (item.disabled === true) return false;
  if (isCommandItemRisky(item, query) && !manuallySelected) return false;
  return true;
}

/** Guards concrete primary or secondary action activation against disabled rows or unsatisfied `needs`. */
export function canActivateCommandAction(
  item: CommandItem,
  action: CommandItemAction | undefined,
  query: string,
  manuallySelected: boolean,
  includeItemNeeds = true,
): boolean {
  if (item.disabled === true) return false;
  if (isCommandActionRisky(item, action, query, includeItemNeeds) && !manuallySelected)
    return false;
  return true;
}

function matchesScope(item: CommandItem, scope: CommandScope): boolean {
  if (scope === "all") return true;
  if (item.scopes !== undefined) return item.scopes.includes(scope);
  return DOMAIN_DEFAULT_SCOPES[item.domain].includes(scope);
}

function matchesParsedQueryKind(item: CommandItem, queryKind: ParsedCommandQuery["kind"]): boolean {
  if (queryKind === "doc-symbol") {
    return item.domain === "codeSymbol" && item.symbolKind === "document";
  }
  if (queryKind === "workspace-symbol") {
    return item.domain === "codeSymbol" && item.symbolKind !== "document";
  }
  return !(item.domain === "codeSymbol" && item.symbolKind === "document");
}

function isGatedTabularItem(
  item: CommandItem,
  fuzzyQuery: string,
  effectiveScope: CommandScope,
): boolean {
  if (effectiveScope === "data") return false;
  if (fuzzyQuery.length >= 2) return false;
  if (item.domain !== "table" && item.domain !== "i18n") return false;
  return item.tabularKind !== "file";
}

function scoreItemFuzzy(item: CommandItem, tokens: readonly FuzzyQueryToken[]): number | null {
  if (tokens.length === 0) return 0;

  const index = getPreparedIndex(item);
  const titleScore = scorePreparedFuzzyText(index.title, tokens);
  const pathScore =
    index.path !== null ? scorePreparedFuzzyText(index.path, tokens, { pathMode: true }) : null;
  const keywordScore =
    index.keywords !== null ? scorePreparedFuzzyText(index.keywords, tokens) : null;

  let best: number | null = titleScore !== null ? titleScore + 120 : null;
  if (pathScore !== null) {
    const weighted = pathScore + 100;
    best = best === null || weighted > best ? weighted : best;
  }
  if (keywordScore !== null) {
    const weighted = keywordScore - 200;
    best = best === null || weighted > best ? weighted : best;
  }
  if (best !== null) return best;

  if (tokens.length > 1) {
    const combinedScore = scorePreparedFuzzyText(getCombinedCandidate(item, index), tokens);
    if (combinedScore !== null) return combinedScore - 400;
  }

  if (item.prefiltered) return 3_000;
  return null;
}

/** Lower is more recent; never used is `Infinity`. */
const compareRecency = (a: number, b: number): number => (a < b ? -1 : a > b ? 1 : 0);

/** How well it matches first; among equal matches what the engine wrote comes last, then recent use, then place. */
function compareRankedItems(a: RankedCommandItem, b: RankedCommandItem): number {
  return (
    Number(a.risky) - Number(b.risky) ||
    Number(a.item.disabled === true) - Number(b.item.disabled === true) ||
    b.score - a.score ||
    Number(a.item.generated === true) - Number(b.item.generated === true) ||
    compareRecency(a.recency, b.recency) ||
    compareAscii(a.item.path ?? a.item.title, b.item.path ?? b.item.title) ||
    compareAscii(a.item.title, b.item.title) ||
    compareAscii(a.item.id, b.item.id)
  );
}

function clampCap(raw: number, ceiling: number): number {
  if (!Number.isFinite(raw)) return ceiling;
  return Math.min(ceiling, Math.max(0, Math.floor(raw)));
}

export interface RankCommandItemsOptions {
  readonly query: string;
  readonly mode: CommandDialogMode;
  readonly scope: CommandScope;
  readonly scopeSource?: CommandScopeSource;
  readonly pageKind?: CommandPageKind;
  readonly frecency?: FrecencyStore;
  readonly maxTotalRows?: number;
  readonly maxRecentItems?: number;
}

export interface RankCommandItemsResult {
  readonly sections: readonly CommandSection[];
  readonly flatItems: readonly RankedCommandItem[];
  readonly totalMatched: number;
  readonly truncatedCount: number;
  readonly autoHighlightSafe: boolean;
  readonly effectiveScope: CommandScope;
  readonly queryKind: ParsedCommandQuery["kind"];
  readonly fuzzyQuery: string;
}

interface SectionBucket {
  readonly title: string;
  readonly order: number;
  /** Order-independent minimum domain cap across all items placed in this section. */
  minDomainCap: number;
  readonly items: RankedCommandItem[];
}

/**
 * Ranks and groups command dialog items across all domains while enforcing:
 * - Spatial stability: category lists are never reordered by frecency; frecency lives
 *   exclusively in the top `Recent & Common` section when `scope === "all"` and query is empty.
 * - Query-kind isolation (`@` doc symbols, `#` workspace symbols) & tabular entry gating.
 * - Stateless destructive `needs` safety guard propagation.
 * - Clamped group & total row capping (`<= 80` visible rows, `<= 5` recent items).
 */
export function rankCommandItems(
  items: readonly CommandItem[],
  options: RankCommandItemsOptions,
): RankCommandItemsResult {
  const {
    query,
    mode,
    scope,
    scopeSource,
    pageKind = "root",
    frecency,
    maxTotalRows = MAX_TOTAL_VISIBLE_ROWS,
    maxRecentItems = MAX_RECENT_ITEMS,
  } = options;

  const effectiveMaxTotalRows = clampCap(maxTotalRows, MAX_TOTAL_VISIBLE_ROWS);
  const effectiveMaxRecentItems = clampCap(maxRecentItems, MAX_RECENT_ITEMS);

  // Prefix shortcuts in `command` mode are consumed solely in `store.applyInput`;
  // stored frame queries in `command` mode are always literal text scoped to `scope`.
  const parsed = parseCommandQuery(query, mode, scope, {
    ...(scopeSource !== undefined && { scopeSource }),
    allowPrefix: mode === "quickOpen",
    pageKind,
  });
  const { effectiveScope, fuzzyQuery } = parsed;
  const tokens = tokenizeFuzzyQuery(fuzzyQuery);
  if (tokens === null) {
    return {
      sections: [],
      flatItems: [],
      totalMatched: 0,
      truncatedCount: 0,
      autoHighlightSafe: false,
      effectiveScope,
      queryKind: parsed.kind,
      fuzzyQuery,
    };
  }
  const isEmptyQuery = tokens.length === 0;

  const buckets = new Map<string, SectionBucket>();
  const eligibleById =
    isEmptyQuery &&
    pageKind === "root" &&
    effectiveScope === "all" &&
    parsed.kind === "standard" &&
    frecency
      ? new Map<string, CommandItem>()
      : null;

  let sectionOrder = 0;
  const recentIds = frecency?.topIds() ?? [];
  const recencyOf = new Map(recentIds.map((id, index) => [id, index]));

  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    if (!matchesParsedQueryKind(item, parsed.kind)) continue;
    if (pageKind !== "sub" && !matchesScope(item, effectiveScope)) continue;
    if (isEmptyQuery && pageKind === "root" && item.onlyFound === true) continue;
    if (pageKind !== "sub" && isGatedTabularItem(item, fuzzyQuery, effectiveScope)) continue;

    if (
      eligibleById !== null &&
      item.disabled !== true &&
      item.needs === undefined &&
      item.frecencyEligible !== false
    ) {
      eligibleById.set(item.id, item);
    }

    const fuzzyScore = isEmptyQuery ? 0 : scoreItemFuzzy(item, tokens);
    if (fuzzyScore === null) continue;

    const risky = isCommandItemRisky(item, fuzzyQuery);
    const domainScore = DOMAIN_PRIORITY[item.domain];
    const inUnifiedAll = effectiveScope === "all" && parsed.kind === "standard";
    const allScopeDomainAdjust = inUnifiedAll && item.domain === "codeSymbol" ? -4_000 : 0;
    const openTabBoost = !isEmptyQuery && item.openTab === true ? 450 : 0;
    const contextualBoost = item.contextual === true ? 300 : 0;
    const disabledPenalty = item.disabled === true ? -2_000 : 0;
    const riskyPenalty = risky ? -5_000 : 0;
    const totalScore =
      fuzzyScore +
      domainScore +
      allScopeDomainAdjust +
      openTabBoost +
      contextualBoost +
      disabledPenalty +
      riskyPenalty;
    const domainCap = ALL_SCOPE_DOMAIN_CAPS[item.domain];

    let bucket = buckets.get(item.section);
    if (!bucket) {
      bucket = {
        title: item.section,
        order: sectionOrder++,
        minDomainCap: domainCap,
        items: [],
      };
      buckets.set(item.section, bucket);
    } else if (domainCap < bucket.minDomainCap) {
      bucket.minDomainCap = domainCap;
    }

    bucket.items.push({
      item,
      score: totalScore,
      risky,
      fromRecent: false,
      // Only files: command lists keep their place however often they are used.
      recency: item.path === undefined ? Infinity : (recencyOf.get(item.id) ?? Infinity),
    });
  }

  const orderedBuckets = [...buckets.values()];
  if (!isEmptyQuery) {
    for (const bucket of orderedBuckets) {
      bucket.items.sort(compareRankedItems);
    }
    orderedBuckets.sort((a, b) => {
      const topA = a.items[0]!;
      const topB = b.items[0]!;
      return (
        Number(topA.risky) - Number(topB.risky) ||
        Number(topA.item.disabled === true) - Number(topB.item.disabled === true) ||
        topB.score - topA.score ||
        // Of sections that match as well, one led by an engine-generated file comes last.
        Number(topA.item.generated === true) - Number(topB.item.generated === true) ||
        a.order - b.order
      );
    });
  }

  const sections: CommandSection[] = [];
  const flatItems: RankedCommandItem[] = [];
  let totalMatched = 0;
  let remainingBudget = effectiveMaxTotalRows;

  if (eligibleById !== null && frecency && effectiveMaxRecentItems > 0 && remainingBudget > 0) {
    // Filter across the entire bounded history before applying the 5-item recent cap.
    const recentRanked: RankedCommandItem[] = [];
    for (const id of recentIds) {
      const item = eligibleById.get(id);
      if (!item) continue;
      recentRanked.push({
        item,
        score: DOMAIN_PRIORITY[item.domain] + (item.contextual ? 300 : 0),
        risky: false,
        fromRecent: true,
        recency: recencyOf.get(id) ?? Infinity,
      });
      if (
        recentRanked.length >= effectiveMaxRecentItems ||
        recentRanked.length >= remainingBudget
      ) {
        break;
      }
    }
    if (recentRanked.length > 0) {
      totalMatched += recentRanked.length;
      remainingBudget -= recentRanked.length;
      sections.push({
        id: RECENT_SECTION_ID,
        title: RECENT_SECTION_TITLE,
        items: recentRanked,
        totalCount: recentRanked.length,
        truncatedCount: 0,
      });
      for (const entry of recentRanked) flatItems.push(entry);
    }
  }

  for (const bucket of orderedBuckets) {
    const sectionTotal = bucket.items.length;
    totalMatched += sectionTotal;

    const perGroupCap =
      pageKind === "sub" || effectiveScope !== "all" ? effectiveMaxTotalRows : bucket.minDomainCap;
    const allowed = Math.min(sectionTotal, perGroupCap, remainingBudget);
    if (allowed > 0) {
      const visible = bucket.items.slice(0, allowed);
      remainingBudget -= visible.length;
      sections.push({
        id: bucket.title,
        title: bucket.title,
        items: visible,
        totalCount: sectionTotal,
        truncatedCount: sectionTotal - visible.length,
      });
      for (const entry of visible) flatItems.push(entry);
    }
  }

  const firstItem = flatItems[0];
  const autoHighlightSafe =
    firstItem !== undefined && !firstItem.risky && firstItem.item.disabled !== true;

  return {
    sections,
    flatItems,
    totalMatched,
    truncatedCount: totalMatched - flatItems.length,
    autoHighlightSafe,
    effectiveScope,
    queryKind: parsed.kind,
    fuzzyQuery,
  };
}

/** Convenience wrapper ranking items directly from a `CommandDialogState` snapshot. */
export function rankCommandDialogState(
  items: readonly CommandItem[],
  state: CommandDialogState,
  extras: Omit<
    RankCommandItemsOptions,
    "query" | "mode" | "scope" | "scopeSource" | "pageKind"
  > = {},
): RankCommandItemsResult {
  const context = toCommandRankContext(state);
  if (context === null) {
    return {
      sections: [],
      flatItems: [],
      totalMatched: 0,
      truncatedCount: 0,
      autoHighlightSafe: false,
      effectiveScope: "all",
      queryKind: "standard",
      fuzzyQuery: "",
    };
  }
  return rankCommandItems(items, {
    ...context,
    ...extras,
  });
}
