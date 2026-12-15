import type { IconSource } from "./icon";

export interface PickerItem {
  readonly id: string;
  readonly title: string;
  /** Found by these too, e.g. its name in code. */
  readonly keywords?: string;
  readonly icon?: IconSource;
  /** Optional file path rendered with `<FileIcon>` instead of monochrome `icon`. */
  readonly fileIconPath?: string;
  /** The address of a picture, in the place of the icon. */
  readonly picture?: string;
  /** Shown at the end of the row, e.g. a shortcut. */
  readonly hint?: string;
  readonly group?: string;
  /** Source/category tab id used when browsing without a search query (e.g. "project" | "builtin"). */
  readonly tab?: string;
  /** Compact inline source/category label shown in combined cross-tab search results. */
  readonly tag?: string;
  readonly disabled?: boolean;
  /** Takes something away, so Enter must not mean it by chance: it needs a search that fits this. */
  readonly needs?: RegExp;
  /** Already filtered by an external matcher (e.g. LSP fuzzy symbols), so substring filtering keeps it. */
  readonly prefiltered?: boolean;
}

export interface PickerTab {
  readonly id: string;
  readonly label: string;
  readonly count?: number;
}

export interface PickerSection {
  readonly key: string;
  readonly title: string | null;
  readonly items: readonly { readonly item: PickerItem; readonly itemIndex: number }[];
}

export const THUMBNAIL_MIN_ZOOM = 48;
export const THUMBNAIL_MAX_ZOOM = 144;
export const THUMBNAIL_DEFAULT_ZOOM = 80;
export const THUMBNAIL_ZOOM_STEP = 16;

export const clampThumbnailZoom = (zoom: number): number =>
  Math.min(THUMBNAIL_MAX_ZOOM, Math.max(THUMBNAIL_MIN_ZOOM, Math.round(zoom)));

export const isBrowseQuery = (text: string): boolean => text.trim() === "";
export const isExactEmptyQuery = (text: string): boolean => text === "";

export function gridColumnCount(containerWidth: number, tileSize: number, gap = 4): number {
  const safeWidth = Math.max(tileSize, containerWidth);
  return Math.max(1, Math.floor((safeWidth + gap) / (tileSize + gap)));
}

export function chunkGridRows<T>(items: readonly T[], columns: number): readonly (readonly T[])[] {
  const cols = Math.max(1, columns);
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += cols) {
    out.push(items.slice(i, i + cols));
  }
  return out;
}

export interface PickerMemory {
  readonly scrollTop: number;
  readonly activeTab?: string;
  readonly viewMode?: "list" | "grid";
  readonly zoom?: number;
}

const MAX_MEMORY = 64;
const pickerMemory = new Map<string, PickerMemory>();

export function readPickerMemory(key: string): PickerMemory | undefined {
  return pickerMemory.get(key);
}

export function writePickerMemory(key: string, patch: Partial<PickerMemory>): PickerMemory {
  const prev = pickerMemory.get(key) ?? { scrollTop: 0 };
  const next: PickerMemory = { ...prev, ...patch };
  pickerMemory.delete(key);
  pickerMemory.set(key, next);
  if (pickerMemory.size > MAX_MEMORY) {
    const oldest = pickerMemory.keys().next().value;
    if (oldest !== undefined) pickerMemory.delete(oldest);
  }
  return next;
}

export function clearPickerMemory(key?: string): void {
  if (key === undefined) pickerMemory.clear();
  else pickerMemory.delete(key);
}

/** Every word has to occur somewhere in the title, the keywords or the id. */
const matches = (item: PickerItem, text: string) => {
  if (item.prefiltered) return true;
  const haystack = `${item.title} ${item.keywords ?? ""} ${item.id}`.toLowerCase();
  return text
    .toLowerCase()
    .split(/\s+/)
    .every((word) => haystack.includes(word));
};

/** 0 fits best. */
function distanceOf(item: PickerItem, text: string): number {
  const title = item.title.toLowerCase();
  if (title === text) return 0;
  if (title.startsWith(text)) return 1;
  return title.includes(text) ? 2 : 3;
}

const isRisky = ({ needs }: PickerItem, text: string) => needs !== undefined && !needs.test(text);

/** The best first, without pulling groups apart. What cannot be used, or would take something away, comes last. */
export function findItems(items: readonly PickerItem[], text: string): readonly PickerItem[] {
  const wanted = text.trim().toLowerCase();
  const found = items
    .filter((item) => matches(item, wanted))
    .map((item) => ({
      item,
      last: Number(item.disabled === true) + 2 * Number(isRisky(item, wanted)),
      distance: distanceOf(item, wanted),
    }));
  const best = new Map<string | undefined, number>();
  for (const { item, last, distance } of found) {
    if (last === 0) best.set(item.group, Math.min(distance, best.get(item.group) ?? 3));
  }
  const groups = [...new Set(found.map(({ item }) => item.group))];
  const rank = (group: string | undefined) => 1000 * (best.get(group) ?? 4) + groups.indexOf(group);
  return found
    .sort(
      (a, b) =>
        a.last - b.last || rank(a.item.group) - rank(b.item.group) || a.distance - b.distance,
    )
    .map(({ item }) => item);
}

/** Groups contiguous items by their `group` into sticky-header sections. */
function groupSections(items: readonly PickerItem[]): readonly PickerSection[] {
  const sections: Array<{
    readonly key: string;
    readonly title: string | null;
    readonly items: Array<{ readonly item: PickerItem; readonly itemIndex: number }>;
  }> = [];
  let prevGroup: string | undefined;
  let hasGroup = false;
  for (let i = 0; i < items.length; i++) {
    const item = items[i] as PickerItem;
    if (item.group !== prevGroup || !hasGroup) {
      sections.push({
        key: `s:${i}:${item.group ?? ""}`,
        title: item.group ?? null,
        items: [],
      });
      prevGroup = item.group;
      hasGroup = true;
    }
    sections.at(-1)!.items.push({ item, itemIndex: i });
  }
  return sections;
}

/**
 * Synchronously resolves picker items, sections, and whether auto-highlight is safe for `text`.
 * Preserves spatial order (never hoists `current` to the top) and searches across all tabs when `text` is non-empty.
 */
export function orderPickerItems(
  items: readonly PickerItem[],
  first: readonly PickerItem[],
  text: string,
  _current?: string,
  activeTab?: string,
): {
  readonly order: readonly PickerItem[];
  readonly sections: readonly PickerSection[];
  readonly safe: boolean;
} {
  const isSearching = !isBrowseQuery(text);
  const browsed =
    activeTab !== undefined && activeTab !== "all"
      ? first.filter((item) => item.tab === activeTab)
      : first;
  const order = isSearching ? findItems(items, text) : browsed;
  const safe = order[0] !== undefined && !isRisky(order[0], text);
  return { order, sections: groupSections(order), safe };
}

export interface PickerScrollTarget {
  scrollTop: number;
}

export interface PickerScrollController {
  readonly browseScrollTop: number;
  readonly pendingRestore: number | null;
  readonly hasRestored: boolean;
  onScroll(scrollTop: number, query: string): void;
  onQueryChange(prevQuery: string, nextQuery: string, currentScrollTop: number | null): void;
  onTabSelect(tabId: string, query: string): boolean;
  tryRestore(
    target: PickerScrollTarget | null,
    options: {
      readonly query: string;
      readonly hasSections: boolean;
      readonly isGrid: boolean;
      readonly gridMeasured: boolean;
    },
  ): "restored" | "initial" | "deferred";
  recordInitialScroll(scrollTop: number): void;
}

/**
 * Manages browse `scrollTop` preservation across search filtering, zero-match list unmounts,
 * source tab clicks while typing, and delayed grid width measurement.
 */
export function createPickerScrollController(scrollMemoryKey?: string): PickerScrollController {
  const saved = scrollMemoryKey ? readPickerMemory(scrollMemoryKey) : undefined;
  let browseScrollTop = saved?.scrollTop ?? 0;
  let pendingRestore: number | null = saved !== undefined ? saved.scrollTop : null;
  let hasRestored = false;

  const saveBrowse = (scrollTop: number) => {
    browseScrollTop = scrollTop;
    if (scrollMemoryKey) writePickerMemory(scrollMemoryKey, { scrollTop });
  };

  return {
    get browseScrollTop() {
      return browseScrollTop;
    },
    get pendingRestore() {
      return pendingRestore;
    },
    get hasRestored() {
      return hasRestored;
    },
    onScroll(scrollTop: number, query: string) {
      if (!hasRestored || !isExactEmptyQuery(query)) return;
      saveBrowse(scrollTop);
    },
    onQueryChange(prevQuery: string, nextQuery: string, currentScrollTop: number | null) {
      const wasEmpty = isExactEmptyQuery(prevQuery);
      const nextEmpty = isExactEmptyQuery(nextQuery);
      if (wasEmpty && !nextEmpty) {
        if (hasRestored && currentScrollTop !== null) saveBrowse(currentScrollTop);
        pendingRestore = null;
        hasRestored = false;
      } else if (!wasEmpty && nextEmpty) {
        pendingRestore = browseScrollTop;
        hasRestored = false;
      }
    },
    onTabSelect(tabId: string, query: string) {
      if (!isExactEmptyQuery(query)) {
        if (scrollMemoryKey) writePickerMemory(scrollMemoryKey, { activeTab: tabId });
        return false;
      }
      browseScrollTop = 0;
      pendingRestore = null;
      hasRestored = true;
      if (scrollMemoryKey) writePickerMemory(scrollMemoryKey, { activeTab: tabId, scrollTop: 0 });
      return true;
    },
    tryRestore(target, { query, hasSections, isGrid, gridMeasured }) {
      if (!isExactEmptyQuery(query) || !hasSections || !target) return "deferred";
      if (isGrid && !gridMeasured) return "deferred";
      if (pendingRestore !== null) {
        target.scrollTop = pendingRestore;
        pendingRestore = null;
        hasRestored = true;
        return "restored";
      }
      if (!hasRestored) {
        hasRestored = true;
        return "initial";
      }
      return "restored";
    },
    recordInitialScroll(scrollTop: number) {
      saveBrowse(scrollTop);
    },
  };
}

export interface PickerActivator {
  onTextChange(text: string): void;
  onHighlight(item: PickerItem | undefined, reason: string): void;
  onArrowKey(order: readonly PickerItem[]): void;
  onPointerDown(item: PickerItem): void;
  activate(item: PickerItem): boolean;
}

/** Tracks live query text and manual highlight so activation guards `needs` items against accidental Enter. */
export function createPickerActivator(onPick: (id: string) => void): PickerActivator {
  let liveText = "";
  let currentId: string | null = null;
  let manualId: string | null = null;
  return {
    onTextChange(text: string) {
      liveText = text;
      manualId = null;
    },
    onHighlight(item: PickerItem | undefined, reason: string) {
      currentId = item?.id ?? null;
      if (reason === "keyboard" || reason === "pointer") manualId = currentId;
      else manualId = null;
    },
    onArrowKey(order: readonly PickerItem[]) {
      // Base UI does not fire `onItemHighlighted` if pressing ArrowDown/Up keeps index 0 on a 1-item list.
      if (currentId !== null && order.some((item) => item.id === currentId)) {
        manualId = currentId;
      } else if (order.length === 1) {
        manualId = order[0]!.id;
      }
    },
    onPointerDown(item: PickerItem) {
      currentId = item.id;
      manualId = item.id;
    },
    activate(item: PickerItem): boolean {
      if (item.disabled === true) return false;
      if (item.needs !== undefined && !item.needs.test(liveText) && manualId !== item.id) {
        return false;
      }
      onPick(item.id);
      return true;
    },
  };
}
