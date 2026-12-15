import type { CodeTreeEntry } from "../../codeRoutes";
import type { IconName } from "../../ui";
import { compareAscii } from "./searchModel";

export type ParsedQuickOpenQuery =
  | { readonly kind: "doc-symbol"; readonly query: string }
  | { readonly kind: "workspace-symbol"; readonly query: string }
  | {
      readonly kind: "file";
      readonly pathQuery: string;
      readonly line?: number;
      readonly column?: number;
    };

export type QuickOpenSectionName = "Open" | "Scenes" | "Prefabs" | "Data" | "Source" | "Assets";
export type QuickOpenCategory = Exclude<QuickOpenSectionName, "Open">;
export type QuickOpenDestination = "visual" | "source";

export const QUICK_OPEN_SECTION_ORDER: readonly QuickOpenSectionName[] = [
  "Open",
  "Scenes",
  "Prefabs",
  "Data",
  "Source",
  "Assets",
];

const LINE_COL_RE = /^(.*?):(\d+)(?::(\d+))?$/;
const VISUAL_DOC_EXT_RE =
  /\.(?:scene|prefab|csv|messages|tileset\.json|anim\.json|curve\.json|gradient\.json|shader\.json|shape\.json|mesh\.json|tree\.json)$/i;
const IMAGE_ASSET_EXT_RE = /\.(?:png|jpe?g|webp|avif|gif|svg)$/i;
const AUDIO_ASSET_EXT_RE = /\.(?:mp3|ogg|wav|m4a|aac)$/i;
const FONT_ASSET_EXT_RE = /\.(?:ttf|otf|woff2?|fnt)$/i;
const CODE_SOURCE_EXT_RE = /\.(?:[cm]?[tj]sx?|wgsl|glsl)$/i;

const MEDIA_OR_BINARY_ASSET_EXT_RE =
  /\.(?:png|jpe?g|webp|avif|gif|svg|mp3|ogg|wav|m4a|aac|ttf|otf|woff2?|fnt|mp4|webm|ico|cur|ktx2?|dds|bin|wasm)$/i;

const ENGINE_ASSET_ICONS: readonly (readonly [string, IconName])[] = [
  [".curve.json", "line"],
  [".gradient.json", "brush"],
  [".shader.json", "settings"],
  [".shape.json", "polygon"],
  [".mesh.json", "mesh"],
  [".tree.json", "aiAgent"],
  [".tileset.json", "tileLayer"],
  [".tilemap.json", "tileLayer"],
  [".wfc.json", "tileLayer"],
  [".anim.json", "animation"],
  [".atlas.json", "sprite"],
  [".skinset.json", "sprite"],
  [".clip.json", "audioSource"],
];

/** Parses `Mod+P` input into file/line/column, `@` document-symbol, or `#` workspace-symbol mode. */
export function parseQuickOpenQuery(raw: string): ParsedQuickOpenQuery {
  const trimmed = raw.trimStart();
  if (trimmed.startsWith("@")) {
    return { kind: "doc-symbol", query: trimmed.slice(1).trim() };
  }
  if (trimmed.startsWith("#")) {
    return { kind: "workspace-symbol", query: trimmed.slice(1).trim() };
  }
  const match = LINE_COL_RE.exec(trimmed.trim());
  if (match) {
    const [, pathPart = "", lineStr = "1", colStr] = match;
    const line = Math.max(1, Number(lineStr));
    const column = colStr ? Math.max(1, Number(colStr)) : 1;
    if (Number.isSafeInteger(line) && Number.isSafeInteger(column)) {
      return { kind: "file", pathQuery: pathPart.trim(), line, column };
    }
  }
  return { kind: "file", pathQuery: trimmed.trim() };
}

const RESERVED_QUICK_OPEN_SEGMENTS = new Set(["..", ".", "", ".git", "node_modules", "releases"]);
const NOISE_TREE_SEGMENTS = new Set([
  ".ds_store",
  "thumbs.db",
  ".archived",
  ".agents",
  ".claude",
  ".codex",
  ".cursor",
  ".vscode",
  ".idea",
  ".github",
]);
const TAKTEN_QUICK_OPEN_ALLOWLIST = new Set([
  "tables.ts",
  "messages.ts",
  "documents.ts",
  "prefabs.ts",
  "shaders.gen.ts",
  "assets.d.ts",
  "env.d.ts",
  "wfc.d.ts",
  "animation.d.ts",
  "scene.schema.json",
  "prefab.schema.json",
  "takten.schema.json",
]);

/** Returns true for OS junk, archive folders, and hidden tool/IDE directories excluded from file lists. */
export function isNoiseTreePath(path: string): boolean {
  const lower = path.toLowerCase();
  if (lower === "tsconfig.engine-lsp.json") return true;
  return lower.split("/").some((seg) => NOISE_TREE_SEGMENTS.has(seg));
}

/** Written by the engine (`.takten/`), not by people: listed after everything else. */
export function isGeneratedQuickOpenPath(path: string): boolean {
  return path.split("/", 1)[0]?.toLowerCase() === ".takten";
}

/** Returns true for binary/media assets and screenshot directories excluded from Code-scope Quick Open. */
export function isAssetOnlyQuickOpenPath(path: string): boolean {
  const lower = path.toLowerCase();
  if (MEDIA_OR_BINARY_ASSET_EXT_RE.test(lower)) return true;
  return lower.startsWith("art/") || lower.startsWith("docs/screenshots/");
}

function isSafeQuickOpenPath(path: string): boolean {
  if (path.length === 0 || path.startsWith("/") || path.endsWith("/") || /[\\\0:]/.test(path)) {
    return false;
  }
  if (isNoiseTreePath(path)) {
    return false;
  }
  const segs = path.split("/");
  if (segs[0]?.toLowerCase() === "dist") {
    return false;
  }
  if (segs.some((seg) => RESERVED_QUICK_OPEN_SEGMENTS.has(seg.toLowerCase()))) {
    return false;
  }
  if (segs.some((seg, idx) => seg.toLowerCase() === ".takten" && idx > 0)) {
    return false;
  }
  if (segs[0]?.toLowerCase() === ".takten") {
    return segs[0] === ".takten" && segs.length === 2 && TAKTEN_QUICK_OPEN_ALLOWLIST.has(segs[1]!);
  }
  return true;
}

function isWordStart(path: string, idx: number): boolean {
  if (idx === 0) return true;
  const prev = path.charCodeAt(idx - 1);
  const curr = path.charCodeAt(idx);
  if (prev === 47 || prev === 46 || prev === 45 || prev === 95) return true; // / . - _
  // camelCase boundary: lowercase followed by uppercase
  return prev >= 97 && prev <= 122 && curr >= 65 && curr <= 90;
}

/**
 * Scores a candidate file path against `query`:
 * exact > basename prefix > basename substring > path substring > ordered fuzzy subsequence.
 */
export function scoreQuickOpenPath(path: string, query: string): number | null {
  if (query === "") return 0;
  const lowerPath = path.toLowerCase();
  const lowerQuery = query.toLowerCase();
  const slashIdx = path.lastIndexOf("/");
  const baseStart = slashIdx + 1;
  const lowerBase = lowerPath.slice(baseStart);

  if (lowerPath === lowerQuery) return 10_000 - path.length * 0.01;
  if (lowerBase === lowerQuery) return 9_000 - path.length * 0.01;
  const dotIdx = lowerBase.indexOf(".");
  const lowerStem = dotIdx > 0 ? lowerBase.slice(0, dotIdx) : lowerBase;
  if (dotIdx > 0 && lowerStem === lowerQuery) return 8_700 - path.length * 0.01;
  if (lowerBase.startsWith(lowerQuery)) return 8_000 - path.length * 0.01;

  const baseIdx = lowerBase.indexOf(lowerQuery);
  if (baseIdx >= 0) {
    return 7_000 - baseIdx * 0.5 - path.length * 0.01;
  }

  const pathIdx = lowerPath.indexOf(lowerQuery);
  if (pathIdx >= 0) {
    return 6_000 - pathIdx * 0.25 - path.length * 0.01;
  }

  // Ordered subsequence match with boundary & adjacency bonuses.
  let qi = 0;
  let score = 2_000;
  let prevMatch = -2;
  for (let pi = 0; pi < lowerPath.length && qi < lowerQuery.length; pi++) {
    if (lowerPath[pi] === lowerQuery[qi]) {
      if (pi >= baseStart) score += 20;
      if (isWordStart(path, pi)) score += 35;
      if (pi === prevMatch + 1) score += 25;
      else if (prevMatch >= 0) score -= Math.min(12, pi - prevMatch - 1);
      prevMatch = pi;
      qi++;
    }
  }
  if (qi < lowerQuery.length) return null;
  return score - path.length * 0.05;
}

/** Classifies a project file entry into its QuickOpen type section and semantic icon. */
export function classifyQuickOpenEntry(entry: Pick<CodeTreeEntry, "path" | "managed">): {
  readonly category: QuickOpenCategory;
  readonly icon: IconName;
} {
  const lower = entry.path.toLowerCase();
  if (lower.endsWith(".scene")) return { category: "Scenes", icon: "scene" };
  if (lower.endsWith(".prefab")) return { category: "Prefabs", icon: "prefab" };
  if (lower.endsWith(".csv") || lower.endsWith(".messages")) {
    return { category: "Data", icon: "components" };
  }
  if (IMAGE_ASSET_EXT_RE.test(lower)) return { category: "Assets", icon: "sprite" };
  if (AUDIO_ASSET_EXT_RE.test(lower)) return { category: "Assets", icon: "audioSource" };
  if (FONT_ASSET_EXT_RE.test(lower)) return { category: "Assets", icon: "text" };
  for (const [suffix, icon] of ENGINE_ASSET_ICONS) {
    if (lower.endsWith(suffix)) return { category: "Assets", icon };
  }
  if (entry.managed) return { category: "Data", icon: "components" };
  if (CODE_SOURCE_EXT_RE.test(lower)) return { category: "Source", icon: "code" };
  if (lower.startsWith("assets/")) return { category: "Assets", icon: "file" };
  return { category: "Source", icon: "file" };
}

/** Returns true when `entry` is a visual/managed document whose default open target is the Visual Editor. */
export function isVisualDocumentEntry(
  entry: Pick<CodeTreeEntry, "path" | "managed">,
  canOpenVisual: (path: string) => boolean,
): boolean {
  if (!canOpenVisual(entry.path)) return false;
  return entry.managed || VISUAL_DOC_EXT_RE.test(entry.path);
}

/** Resolves whether choosing an item in QuickOpen opens it in the Visual Editor or Code Workspace. */
export function resolveQuickOpenDestination(
  entry: Pick<CodeTreeEntry, "path" | "managed">,
  options: {
    readonly canOpenVisual: (path: string) => boolean;
    readonly forceSource?: boolean;
    readonly hasLineTarget?: boolean;
  },
): QuickOpenDestination {
  if (options.forceSource || options.hasLineTarget) return "source";
  return isVisualDocumentEntry(entry, options.canOpenVisual) ? "visual" : "source";
}

export interface QuickOpenFilterOptions {
  readonly openTabs?: readonly string[];
  readonly activeFile?: string | null;
  readonly limit?: number;
  readonly excludeAssets?: boolean;
}

/** Filters and ranks project tree file entries for `Mod+P` quick open. */
export function filterQuickOpenFiles(
  entries: readonly CodeTreeEntry[],
  pathQuery: string,
  options: QuickOpenFilterOptions = {},
): readonly CodeTreeEntry[] {
  const { openTabs = [], activeFile = null, limit = 80, excludeAssets = false } = options;
  const openRank = new Map<string, number>();
  if (activeFile !== null) openRank.set(activeFile, 2);
  for (const tabFile of openTabs) {
    if (!openRank.has(tabFile)) openRank.set(tabFile, 1);
  }

  const candidates: Array<{
    readonly entry: CodeTreeEntry;
    readonly score: number;
    readonly tabPriority: number;
    readonly generated: boolean;
  }> = [];

  for (const entry of entries) {
    if (entry.kind !== "file") continue;
    if (!isSafeQuickOpenPath(entry.path)) continue;
    if (excludeAssets && isAssetOnlyQuickOpenPath(entry.path)) continue;
    const score = scoreQuickOpenPath(entry.path, pathQuery);
    if (score === null) continue;
    candidates.push({
      entry,
      score,
      tabPriority: openRank.get(entry.path) ?? 0,
      generated: isGeneratedQuickOpenPath(entry.path),
    });
  }

  candidates.sort((a, b) => {
    const scoreA = a.score + (pathQuery === "" ? 0 : a.tabPriority * 300);
    const scoreB = b.score + (pathQuery === "" ? 0 : b.tabPriority * 300);
    return (
      scoreB - scoreA ||
      // Among equal matches, and always while browsing, what the engine wrote comes last.
      Number(a.generated) - Number(b.generated) ||
      (pathQuery === "" ? 0 : b.tabPriority - a.tabPriority) ||
      compareAscii(a.entry.path, b.entry.path)
    );
  });

  return candidates.slice(0, limit).map((c) => c.entry);
}

/**
 * Filters currently open tab paths to eligible project files independently of the default
 * browse list's 80-file slice, then sorts alphabetically. Only truncates when an explicit
 * finite positive `limit` is provided.
 */
export function filterQuickOpenOpenFiles(
  entries: readonly CodeTreeEntry[],
  openTabs: readonly string[],
  limit?: number,
): readonly CodeTreeEntry[] {
  const openSet = new Set(openTabs);
  if (openSet.size === 0) return [];
  const eligible: CodeTreeEntry[] = [];
  for (const entry of entries) {
    if (entry.kind !== "file") continue;
    if (!openSet.has(entry.path) || !isSafeQuickOpenPath(entry.path)) continue;
    eligible.push(entry);
  }
  eligible.sort((a, b) => compareAscii(a.path, b.path));
  return limit !== undefined && Number.isFinite(limit) && limit > 0
    ? eligible.slice(0, limit)
    : eligible;
}

export interface QuickOpenGroupedEntry {
  readonly entry: CodeTreeEntry;
  readonly section: QuickOpenSectionName;
  readonly icon: IconName;
  readonly visualDefault: boolean;
}

export interface QuickOpenSection {
  readonly title: QuickOpenSectionName;
  readonly items: readonly QuickOpenGroupedEntry[];
}

export interface QuickOpenSectionsOptions {
  readonly openTabs?: readonly string[];
  readonly canOpenVisual?: (path: string) => boolean;
  readonly openOnly?: boolean;
  readonly limit?: number;
}

/**
 * Ranks and slices matching project files globally first (preserving deterministic ASCII order on
 * equal scores regardless of active/open tabs), then groups winners into `Open`, `Scenes`,
 * `Prefabs`, `Data`, `Source`, and `Assets` sections.
 */
export function buildQuickOpenSections(
  entries: readonly CodeTreeEntry[],
  pathQuery: string,
  options: QuickOpenSectionsOptions = {},
): readonly QuickOpenSection[] {
  const { openTabs = [], canOpenVisual = () => false, openOnly = false, limit } = options;
  const openSet = new Set(openTabs);

  interface ScoredGroupedItem {
    readonly item: QuickOpenGroupedEntry;
    readonly score: number;
  }

  const candidates: ScoredGroupedItem[] = [];

  for (const entry of entries) {
    if (entry.kind !== "file") continue;
    if (!isSafeQuickOpenPath(entry.path)) continue;
    const isOpen = openSet.has(entry.path);
    if (openOnly && !isOpen) continue;
    const score = scoreQuickOpenPath(entry.path, pathQuery);
    if (score === null) continue;
    const { category, icon } = classifyQuickOpenEntry(entry);
    const section: QuickOpenSectionName = isOpen ? "Open" : category;
    candidates.push({
      item: {
        entry,
        section,
        icon,
        visualDefault: isVisualDocumentEntry(entry, canOpenVisual),
      },
      score,
    });
  }

  const isBrowse = pathQuery === "";
  candidates.sort((a, b) => {
    if (isBrowse) return compareAscii(a.item.entry.path, b.item.entry.path);
    return b.score - a.score || compareAscii(a.item.entry.path, b.item.entry.path);
  });

  const selected =
    limit !== undefined && Number.isFinite(limit) && limit > 0
      ? candidates.slice(0, limit)
      : candidates;

  const buckets = new Map<QuickOpenSectionName, ScoredGroupedItem[]>();
  for (const name of QUICK_OPEN_SECTION_ORDER) buckets.set(name, []);
  for (const candidate of selected) {
    buckets.get(candidate.item.section)!.push(candidate);
  }

  const nonEmpty: Array<{
    readonly title: QuickOpenSectionName;
    readonly bestScore: number;
    readonly items: readonly QuickOpenGroupedEntry[];
  }> = [];

  for (const title of QUICK_OPEN_SECTION_ORDER) {
    const list = buckets.get(title)!;
    if (list.length === 0) continue;
    nonEmpty.push({
      title,
      bestScore: list[0]!.score,
      items: list.map((x) => x.item),
    });
  }

  if (!isBrowse) {
    nonEmpty.sort(
      (a, b) =>
        b.bestScore - a.bestScore ||
        QUICK_OPEN_SECTION_ORDER.indexOf(a.title) - QUICK_OPEN_SECTION_ORDER.indexOf(b.title),
    );
  }

  return nonEmpty.map((sec) => ({
    title: sec.title,
    items: sec.items,
  }));
}
