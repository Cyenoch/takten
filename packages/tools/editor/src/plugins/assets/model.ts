/** One thing the panel lists: a folder, or a file of the project by its project path. */
export interface Item {
  readonly path: string;
  readonly name: string;
  readonly isFolder: boolean;
  /** Shown as a picture in the grid. */
  readonly isPicture: boolean;
}

/** One line of the list or grid for arrow-key navigation. */
export interface Line {
  readonly items: readonly Item[];
}

export interface TreeRow {
  readonly kind: "folder" | "file";
  readonly path: string;
  readonly name: string;
  readonly depth: number;
  readonly isFolder: boolean;
  readonly isPicture: boolean;
  readonly expanded: boolean;
  readonly itemCount: number;
}

export interface AssetGridSection {
  readonly key: string;
  readonly folder: string;
  readonly title: string | null;
  readonly items: readonly Item[];
}

export const nameOf = (path: string): string => path.slice(path.lastIndexOf("/") + 1);
export const folderOf = (path: string): string => path.slice(0, Math.max(0, path.lastIndexOf("/")));

const byName = (a: { readonly name: string }, b: { readonly name: string }) =>
  a.name.localeCompare(b.name, "en", { numeric: true });

export interface Query {
  /** Project path; "" is the project itself. */
  readonly folder: string;
  /** Searches every folder when not empty. */
  readonly text: string;
  readonly matchesKind: (file: string) => boolean;
  readonly isPicture: (file: string) => boolean;
  /** Optional explicit empty folders to keep visible when unfiltered. */
  readonly folders?: Iterable<string>;
}

export interface TreeQuery extends Query {
  /** Auto-expands all matching folder branches when a kind filter or search is active. */
  readonly autoExpand?: boolean;
  readonly expanded?: ReadonlySet<string>;
}

function matchesQuery(path: string, words: readonly string[], query: Query): boolean {
  if (!query.matchesKind(path)) return false;
  if (words.length === 0) return true;
  const lower = path.toLowerCase();
  return words.every((word) => lower.includes(word));
}

/**
 * Folders first, then pictures, then the other files; each by name.
 * Folders without any matching descendant (for the active kind/search) are pruned.
 */
export function itemsOf(files: Iterable<string>, query: Query): Item[] {
  const words = query.text.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const folders = new Set<string>();
  const found: Item[] = [];
  const isSearch = words.length > 0;
  const inside = query.folder === "" ? "" : `${query.folder}/`;
  for (const path of files) {
    if (!path.startsWith(inside)) continue;
    if (!matchesQuery(path, words, query)) continue;
    const rest = path.slice(inside.length);
    const slash = rest.indexOf("/");
    if (!isSearch && slash >= 0) {
      folders.add(inside + rest.slice(0, slash));
      continue;
    }
    found.push({ path, name: nameOf(path), isFolder: false, isPicture: query.isPicture(path) });
  }
  if (!isSearch && query.folders) {
    for (const dir of query.folders) {
      if (!dir.startsWith(inside) || dir === query.folder) continue;
      const rest = dir.slice(inside.length);
      if (rest === "") continue;
      const slash = rest.indexOf("/");
      folders.add(slash >= 0 ? inside + rest.slice(0, slash) : dir);
    }
  }
  const folderItems = [...folders].map((path): Item => ({
    path,
    name: nameOf(path),
    isFolder: true,
    isPicture: false,
  }));
  return [
    ...folderItems.sort(byName),
    ...found.filter((item) => item.isPicture).sort(byName),
    ...found.filter((item) => !item.isPicture).sort(byName),
  ];
}

interface TreeFolderNode {
  readonly path: string;
  readonly name: string;
  readonly folders: Map<string, TreeFolderNode>;
  readonly files: Item[];
  itemCount: number;
  explicit?: boolean;
}

/**
 * Builds a recursively pruned collapsible asset tree under `query.folder`.
 * Folders with zero matching descendants are omitted, and matching branches auto-expand when `autoExpand` is true.
 */
export function treeRowsOf(files: Iterable<string>, query: TreeQuery): TreeRow[] {
  const words = query.text.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const inside = query.folder === "" ? "" : `${query.folder}/`;
  const root: TreeFolderNode = {
    path: query.folder,
    name: nameOf(query.folder),
    folders: new Map(),
    files: [],
    itemCount: 0,
  };

  const ensureFolderChain = (parts: readonly string[], markExplicit: boolean): TreeFolderNode => {
    let node = root;
    for (const part of parts) {
      const folderPath = node.path === "" ? part : `${node.path}/${part}`;
      let child = node.folders.get(part);
      if (!child) {
        child = { path: folderPath, name: part, folders: new Map(), files: [], itemCount: 0 };
        node.folders.set(part, child);
      }
      if (markExplicit) child.explicit = true;
      node = child;
    }
    return node;
  };

  for (const path of files) {
    if (!path.startsWith(inside)) continue;
    if (!matchesQuery(path, words, query)) continue;
    const rest = path.slice(inside.length);
    if (rest === "") continue;
    const parts = rest.split("/");
    let node = root;
    node.itemCount++;
    for (let i = 0; i < parts.length - 1; i++) {
      const part = parts[i] as string;
      const folderPath = node.path === "" ? part : `${node.path}/${part}`;
      let child = node.folders.get(part);
      if (!child) {
        child = { path: folderPath, name: part, folders: new Map(), files: [], itemCount: 0 };
        node.folders.set(part, child);
      }
      child.itemCount++;
      node = child;
    }
    node.files.push({
      path,
      name: parts.at(-1) as string,
      isFolder: false,
      isPicture: query.isPicture(path),
    });
  }

  if (words.length === 0 && !query.autoExpand && query.folders) {
    for (const dir of query.folders) {
      if (!dir.startsWith(inside) || dir === query.folder) continue;
      const rest = dir.slice(inside.length);
      if (rest !== "") ensureFolderChain(rest.split("/"), true);
    }
  }

  const rows: TreeRow[] = [];
  const walk = (node: TreeFolderNode, depth: number) => {
    const childFolders = [...node.folders.values()].sort(byName);
    for (const folder of childFolders) {
      if (folder.itemCount === 0 && !folder.explicit) continue;
      const expanded = Boolean(query.autoExpand) || Boolean(query.expanded?.has(folder.path));
      rows.push({
        kind: "folder",
        path: folder.path,
        name: folder.name,
        depth,
        isFolder: true,
        isPicture: false,
        expanded,
        itemCount: folder.itemCount,
      });
      if (expanded) walk(folder, depth + 1);
    }
    for (const file of [...node.files].sort(byName)) {
      rows.push({
        kind: "file",
        path: file.path,
        name: file.name,
        depth,
        isFolder: false,
        isPicture: file.isPicture,
        expanded: false,
        itemCount: 0,
      });
    }
  };
  walk(root, 0);
  return rows;
}

/**
 * Groups matching assets into sticky-header sections for Grid mode.
 * When `groupByFolder` is true (e.g. active search or kind filter), prunes empty folders and groups files by folder.
 */
export function gridSectionsOf(
  files: Iterable<string>,
  query: Query,
  options: { readonly groupByFolder: boolean; readonly rootLabel: string },
): AssetGridSection[] {
  const words = query.text.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!options.groupByFolder) {
    const items = itemsOf(files, query);
    const folders = items.filter((item) => item.isFolder);
    const leafFiles = items.filter((item) => !item.isFolder);
    const sections: AssetGridSection[] = [];
    if (folders.length > 0) {
      sections.push({ key: "folders", folder: query.folder, title: "Folders", items: folders });
    }
    if (leafFiles.length > 0) {
      sections.push({
        key: "files",
        folder: query.folder,
        title: folders.length > 0 ? "Files" : null,
        items: leafFiles,
      });
    }
    return sections;
  }

  const inside = query.folder === "" ? "" : `${query.folder}/`;
  const byFolder = new Map<string, Item[]>();
  for (const path of files) {
    if (!path.startsWith(inside)) continue;
    if (!matchesQuery(path, words, query)) continue;
    const folder = folderOf(path);
    const list = byFolder.get(folder) ?? [];
    list.push({ path, name: nameOf(path), isFolder: false, isPicture: query.isPicture(path) });
    byFolder.set(folder, list);
  }
  return [...byFolder.entries()]
    .sort(([a], [b]) => a.localeCompare(b, "en", { numeric: true }))
    .map(([folder, items]) => ({
      key: `folder:${folder}`,
      folder,
      title: folder === "" ? options.rootLabel : folder,
      items: [...items].sort(byName),
    }));
}

export type Step = "up" | "down" | "left" | "right" | "first" | "last";

/** Chunks grid sections into keyboard navigation lines matching the rendered `columns` count. */
export function gridLinesOf(sections: readonly AssetGridSection[], columns: number): Line[] {
  const cols = Math.max(1, columns);
  const out: Line[] = [];
  for (const section of sections) {
    for (let i = 0; i < section.items.length; i += cols) {
      out.push({ items: section.items.slice(i, i + cols) });
    }
  }
  return out;
}

/** Where the arrow keys lead from `path`: up and down stay in the column where there is one. */
export function stepFrom(lines: readonly Line[], path: string | null, step: Step): string | null {
  const all = lines.flatMap((line) => line.items);
  const first = all[0]?.path ?? null;
  if (step === "first") return first;
  if (step === "last") return all.at(-1)?.path ?? null;
  const at = lines.findIndex((line) => line.items.some((item) => item.path === path));
  if (at < 0) return first;
  const line = lines[at] as Line;
  const column = line.items.findIndex((item) => item.path === path);
  const index = all.findIndex((item) => item.path === path);
  if (step === "left") return all[Math.max(0, index - 1)]?.path ?? null;
  if (step === "right") return all[Math.min(all.length - 1, index + 1)]?.path ?? null;
  const next = lines[at + (step === "down" ? 1 : -1)];
  if (!next) return path;
  return (next.items[Math.min(column, next.items.length - 1)] as Item).path;
}

export interface AssetTargetQuery extends TreeQuery {
  readonly viewMode: "tree" | "grid";
  readonly kindActive?: boolean;
}

/** Resolves which asset path Enter/ArrowDown selects against the displayed tree or grid layout and live search text. */
export function assetSearchTarget(
  files: Iterable<string>,
  query: AssetTargetQuery,
  selected: string | null,
): string | null {
  const isFilterActive = query.text.trim() !== "" || Boolean(query.kindActive);
  const scope: TreeQuery = {
    ...query,
    folder: isFilterActive ? "" : query.folder,
    autoExpand: isFilterActive || Boolean(query.autoExpand),
  };
  const visible: readonly Item[] =
    query.viewMode === "tree"
      ? treeRowsOf(files, scope)
      : gridSectionsOf(files, scope, { groupByFolder: isFilterActive, rootLabel: "" }).flatMap(
          (section) => section.items,
        );
  return (
    (
      visible.find((item) => item.path === selected) ??
      (isFilterActive ? visible.find((item) => !item.isFolder) : undefined) ??
      visible[0]
    )?.path ?? null
  );
}

/** Larger than any picture or sound a game should have, and small enough to hold in memory. */
export const UPLOAD_LIMIT = 64 * 1024 * 1024;

/** As people read a number of bytes. */
export function bytesText(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** Inclusive range selection across visible items for Shift+Click. */
export function selectAssetRange(
  items: readonly Pick<Item, "path">[],
  anchor: string | null,
  to: string,
): string[] {
  const a = anchor === null ? -1 : items.findIndex((item) => item.path === anchor);
  const b = items.findIndex((item) => item.path === to);
  if (a < 0 || b < 0) return [to];
  return items.slice(Math.min(a, b), Math.max(a, b) + 1).map((item) => item.path);
}

export interface PlannedAssetMove {
  readonly from: string;
  readonly to: string;
  readonly isFolder: boolean;
  readonly isEmptyFolder: boolean;
}

export interface BatchMovePlan {
  readonly targetFolder: string;
  readonly moves: readonly PlannedAssetMove[];
  readonly commandMoves: readonly PlannedAssetMove[];
  readonly emptyFolderMoves: readonly PlannedAssetMove[];
}

/**
 * Plans a validated batch asset/folder move into `targetFolder`.
 * Filters to visible sources, collapses selected descendants under selected folders,
 * strips no-op sources already in `targetFolder`, protects `protectedPaths` (e.g. entry scene),
 * rejects cycles and destination collisions, and distinguishes empty directories from `asset.rename` moves.
 */
export function planBatchMove(
  rawSources: readonly string[],
  targetFolder: string,
  context: {
    readonly allFiles: readonly string[];
    readonly emptyFolders?: ReadonlySet<string>;
    readonly visiblePaths?: ReadonlySet<string>;
    readonly protectedPaths?: ReadonlySet<string>;
  },
): BatchMovePlan | null {
  const { allFiles, emptyFolders, visiblePaths, protectedPaths } = context;
  const visible = visiblePaths
    ? rawSources.filter((src) => visiblePaths.has(src))
    : [...rawSources];
  const unique = [...new Set(visible)].sort((a, b) => a.length - b.length || a.localeCompare(b));
  if (unique.length === 0) return null;

  const fileSet = new Set(allFiles);
  const allDirs = new Set<string>(emptyFolders ?? []);
  for (const file of allFiles) {
    let dir = folderOf(file);
    while (dir !== "") {
      allDirs.add(dir);
      dir = folderOf(dir);
    }
  }
  const hasFileDescendants = (dir: string) => allFiles.some((f) => f.startsWith(`${dir}/`));

  // Collapse descendants whose ancestor folder is already included in this move.
  const roots: string[] = [];
  for (const src of unique) {
    if (roots.some((ancestor) => src.startsWith(`${ancestor}/`))) continue;
    roots.push(src);
  }
  if (roots.length === 0) return null;

  for (const src of roots) {
    if (src === targetFolder || targetFolder.startsWith(`${src}/`)) return null;
    if (protectedPaths) {
      for (const prot of protectedPaths) {
        if (prot !== "" && (src === prot || prot.startsWith(`${src}/`))) return null;
      }
    }
  }

  const movable = roots.filter((src) => folderOf(src) !== targetFolder);
  if (movable.length === 0) return null;

  const moves: PlannedAssetMove[] = movable.map((from) => {
    const isFolder = !fileSet.has(from) && (hasFileDescendants(from) || allDirs.has(from));
    const isEmptyFolder = isFolder && !hasFileDescendants(from);
    const to = targetFolder === "" ? nameOf(from) : `${targetFolder}/${nameOf(from)}`;
    return { from, to, isFolder, isEmptyFolder };
  });

  // Preflight collisions (within batch and against non-vacated existing paths).
  const vacatedPrefixes = moves.map((m) => m.from);
  const isVacated = (p: string) => vacatedPrefixes.some((v) => p === v || p.startsWith(`${v}/`));
  const seenTargets = new Set<string>();
  for (const move of moves) {
    if (seenTargets.has(move.to)) return null;
    seenTargets.add(move.to);
    if ((fileSet.has(move.to) || allDirs.has(move.to)) && !isVacated(move.to)) {
      return null;
    }
    if (move.isFolder) {
      const prefix = `${move.from}/`;
      for (const f of allFiles) {
        if (!f.startsWith(prefix)) continue;
        const mapped = `${move.to}/${f.slice(prefix.length)}`;
        if (seenTargets.has(mapped)) return null;
        seenTargets.add(mapped);
        if ((fileSet.has(mapped) || allDirs.has(mapped)) && !isVacated(mapped)) return null;
      }
    }
  }

  return {
    targetFolder,
    moves,
    commandMoves: moves.filter((m) => !m.isEmptyFolder),
    emptyFolderMoves: moves.filter((m) => m.isEmptyFolder),
  };
}

export interface SafeDeleteCandidate {
  readonly path: string;
  readonly places: readonly { readonly file: string }[];
  readonly lines: readonly unknown[];
}

export interface SafeDeletePlan<T extends SafeDeleteCandidate> {
  /** Eligible entries ordered topologically: every referring document/data entry appears BEFORE its targets. */
  readonly eligible: readonly T[];
  /** Entries blocked by code refs, external references, or unbreakable intra-selection reference cycles. */
  readonly blocked: readonly T[];
}

const BLOCKED_ANY_DIR_SEGMENTS = new Set([
  ".git",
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
  ".takten",
  "node_modules",
]);
const BLOCKED_ROOT_DIR_SEGMENTS = new Set([".takten", "node_modules", "releases", "dist", "src"]);

/**
 * Returns whether a project-relative directory path belongs to the editable non-code AssetsPanel
 * directory scope (aligned with `listAssetDirectories` and `classifyTreePath` writable directories).
 */
export function isAssetsDirectoryInScope(relPath: string): boolean {
  const normalized = relPath.normalize("NFC");
  if (normalized === "") return false;
  const segments = normalized.split("/");
  if (segments.some((s) => s === "" || s === "." || s === "..")) return false;
  const folded = segments.map((s) => s.toLowerCase());
  if (folded.some((s) => BLOCKED_ANY_DIR_SEGMENTS.has(s))) return false;
  if (BLOCKED_ROOT_DIR_SEGMENTS.has(folded[0]!)) return false;
  if (segments.length === 1 && folded[0] === "tsconfig.engine-lsp.json") return false;
  return true;
}

/**
 * Plans which selected items can be deleted safely and sorts eligible items in topological
 * dependency order (referrers before targets) while blocking intra-selection cycles.
 */
export function planSafeDelete<T extends SafeDeleteCandidate>(
  entries: readonly T[],
  documentPaths: ReadonlySet<string>,
): SafeDeletePlan<T> {
  const byPath = new Map(entries.map((entry, index) => [entry.path, { entry, index }]));
  const candidateSet = new Set(byPath.keys());

  let changed = true;
  while (changed) {
    changed = false;
    for (const entry of entries) {
      if (!candidateSet.has(entry.path)) continue;
      const blockedByCode = entry.lines.length > 0;
      const blockedByExternalUse = entry.places.some(
        (place) => place.file !== entry.path && !candidateSet.has(place.file),
      );
      if (blockedByCode || blockedByExternalUse) {
        candidateSet.delete(entry.path);
        changed = true;
      }
    }
  }

  // Build referrer -> target DAG among remaining candidates so referrers delete before dependencies.
  const inDegree = new Map<string, number>();
  const targetsByReferrer = new Map<string, string[]>();
  for (const path of candidateSet) {
    inDegree.set(path, 0);
    targetsByReferrer.set(path, []);
  }
  for (const entry of entries) {
    if (!candidateSet.has(entry.path)) continue;
    const seenReferrers = new Set<string>();
    for (const place of entry.places) {
      if (place.file === entry.path || !candidateSet.has(place.file)) continue;
      if (seenReferrers.has(place.file)) continue;
      seenReferrers.add(place.file);
      inDegree.set(entry.path, (inDegree.get(entry.path) ?? 0) + 1);
      targetsByReferrer.get(place.file)!.push(entry.path);
    }
  }

  const queue = [...candidateSet]
    .filter((path) => (inDegree.get(path) ?? 0) === 0)
    .sort((a, b) => {
      const aDoc = documentPaths.has(a) ? 0 : 1;
      const bDoc = documentPaths.has(b) ? 0 : 1;
      return aDoc - bDoc || byPath.get(a)!.index - byPath.get(b)!.index;
    });

  const orderedPaths: string[] = [];
  while (queue.length > 0) {
    const next = queue.shift()!;
    orderedPaths.push(next);
    const downstream = targetsByReferrer.get(next) ?? [];
    for (const target of downstream) {
      const remaining = (inDegree.get(target) ?? 0) - 1;
      inDegree.set(target, remaining);
      if (remaining === 0) queue.push(target);
    }
    queue.sort((a, b) => {
      const aDoc = documentPaths.has(a) ? 0 : 1;
      const bDoc = documentPaths.has(b) ? 0 : 1;
      return aDoc - bDoc || byPath.get(a)!.index - byPath.get(b)!.index;
    });
  }

  const eligibleSet = new Set(orderedPaths);
  const eligible = orderedPaths.map((path) => byPath.get(path)!.entry);
  const blocked = entries.filter((entry) => !eligibleSet.has(entry.path));
  return { eligible, blocked };
}

/** Computes a non-colliding sibling path for duplicating `file`, preserving multi-part extensions. */
export function duplicateAssetPath(
  file: string,
  existing: Iterable<string>,
  suffixLength?: number,
): string {
  const taken = new Set(existing);
  const dir = folderOf(file);
  const base = nameOf(file);
  let extLen = suffixLength ?? 0;
  if (extLen <= 0) {
    const dot = base.lastIndexOf(".");
    extLen = dot > 0 ? base.length - dot : 0;
  }
  const stem = extLen > 0 && extLen < base.length ? base.slice(0, -extLen) : base;
  const ext = extLen > 0 && extLen < base.length ? base.slice(-extLen) : "";
  const prefix = dir === "" ? "" : `${dir}/`;
  let n = 2;
  while (taken.has(`${prefix}${stem}-${n}${ext}`)) n++;
  return `${prefix}${stem}-${n}${ext}`;
}
