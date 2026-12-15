import type { GitDiffMode } from "../../git";

export type VisualDocumentTarget =
  | { readonly kind: "none" }
  | {
      readonly kind: "entities";
      readonly entities: readonly string[];
      readonly focus?: { readonly component: string; readonly field?: string };
    }
  | {
      readonly kind: "cell";
      readonly rowId?: string;
      readonly column?: string;
    };

export type NavigationLocation =
  | {
      readonly mode: "code";
      readonly kind: "file";
      readonly file: string;
      /** 1-based line number (`>= 1`). */
      readonly line: number;
      /** 1-based column number (`>= 1`). */
      readonly column: number;
    }
  | {
      readonly mode: "code";
      readonly kind: "diff";
      readonly file: string;
      readonly diffMode: GitDiffMode;
    }
  | {
      readonly mode: "visual";
      readonly kind: "document";
      readonly file: string;
      readonly target: VisualDocumentTarget;
    }
  | {
      readonly mode: "visual";
      readonly kind: "asset";
      readonly file: string;
    };

export type NavigationRecordReason =
  "seed" | "file-switch" | "mode-switch" | "explicit-jump" | "cursor-leap";

export interface NavigationEntry {
  readonly id: number;
  readonly location: NavigationLocation;
  readonly timestamp: number;
  readonly reason: NavigationRecordReason;
}

export interface NavigationHistoryState {
  readonly entries: readonly NavigationEntry[];
  /** `-1` when empty; otherwise `0 <= cursor < entries.length`. */
  readonly cursor: number;
}

export type NavigationPlaybackState =
  | { readonly phase: "idle" }
  | {
      readonly phase: "restoring";
      /** Monotonically increasing token preventing stale async restores from committing. */
      readonly token: number;
      readonly direction: "back" | "forward";
      readonly targetEntryId: number;
      readonly abort: AbortController;
    };

export interface NavigationHistoryOptions {
  readonly now?: () => number;
  readonly maxEntries?: number;
  readonly codeLineLeapThreshold?: number;
  readonly coalesceWindowMs?: number;
  readonly visualUpgradeWindowMs?: number;
}

function normalizeVisualTarget(target: VisualDocumentTarget): VisualDocumentTarget {
  switch (target.kind) {
    case "none":
      return { kind: "none" };
    case "entities":
      return {
        kind: "entities",
        entities: [...target.entities],
        ...(target.focus !== undefined
          ? {
              focus: {
                component: target.focus.component,
                ...(target.focus.field !== undefined ? { field: target.focus.field } : {}),
              },
            }
          : {}),
      };
    case "cell":
      return {
        kind: "cell",
        ...(target.rowId !== undefined ? { rowId: target.rowId } : {}),
        ...(target.column !== undefined ? { column: target.column } : {}),
      };
  }
}

function normalizeLocation(location: NavigationLocation): NavigationLocation {
  switch (location.mode) {
    case "code":
      if (location.kind === "file") {
        return {
          mode: "code",
          kind: "file",
          file: location.file,
          line: Math.max(1, Math.floor(location.line)),
          column: Math.max(1, Math.floor(location.column)),
        };
      }
      return {
        mode: "code",
        kind: "diff",
        file: location.file,
        diffMode: location.diffMode,
      };
    case "visual":
      if (location.kind === "document") {
        return {
          mode: "visual",
          kind: "document",
          file: location.file,
          target: normalizeVisualTarget(location.target),
        };
      }
      return {
        mode: "visual",
        kind: "asset",
        file: location.file,
      };
  }
}

function visualTargetsEqual(a: VisualDocumentTarget, b: VisualDocumentTarget): boolean {
  if (a.kind !== b.kind) return false;
  switch (a.kind) {
    case "none":
      return true;
    case "entities": {
      if (b.kind !== "entities") return false;
      if (a.entities.length !== b.entities.length) return false;
      for (let i = 0; i < a.entities.length; i++) {
        if (a.entities[i] !== b.entities[i]) return false;
      }
      return (
        (a.focus?.component ?? undefined) === (b.focus?.component ?? undefined) &&
        (a.focus?.field ?? undefined) === (b.focus?.field ?? undefined)
      );
    }
    case "cell":
      return (
        b.kind === "cell" &&
        (a.rowId ?? undefined) === (b.rowId ?? undefined) &&
        (a.column ?? undefined) === (b.column ?? undefined)
      );
  }
}

function locationsEquivalent(a: NavigationLocation, b: NavigationLocation): boolean {
  if (a.mode !== b.mode || a.kind !== b.kind || a.file !== b.file) return false;
  if (a.mode === "code" && b.mode === "code") {
    if (a.kind === "file" && b.kind === "file") {
      return a.line === b.line;
    }
    if (a.kind === "diff" && b.kind === "diff") {
      return a.diffMode === b.diffMode;
    }
    return false;
  }
  if (a.mode === "visual" && b.mode === "visual") {
    if (a.kind === "document" && b.kind === "document") {
      return visualTargetsEqual(a.target, b.target);
    }
    return a.kind === "asset" && b.kind === "asset";
  }
  return false;
}

function isSameDocumentAnchor(a: NavigationLocation, b: NavigationLocation): boolean {
  if (a.mode !== b.mode || a.kind !== b.kind || a.file !== b.file) return false;
  if (a.mode === "code" && b.mode === "code" && a.kind === "diff" && b.kind === "diff") {
    return a.diffMode === b.diffMode;
  }
  return true;
}

function replaceAt<T>(items: readonly T[], index: number, value: T): T[] {
  const next = items.slice();
  next[index] = value;
  return next;
}

function trimTrailingSlashes(path: string): string {
  return path.replace(/\/+$/, "");
}

function rewriteFilePath(file: string, from: string, to: string): string {
  if (file === from) return to;
  const prefix = `${from}/`;
  if (!file.startsWith(prefix)) return file;
  const rest = file.slice(prefix.length);
  return to === "" ? rest : `${to}/${rest}`;
}

/** Formats a concise user-facing label for a `NavigationLocation`. */
export function describeNavigationLocation(location: NavigationLocation): string {
  if (location.mode === "code") {
    return location.kind === "file"
      ? `${location.file}:${location.line}`
      : `${location.file} · diff`;
  }
  if (location.kind === "asset") {
    return `${location.file} · asset`;
  }
  const { target } = location;
  switch (target.kind) {
    case "none":
      return location.file;
    case "entities": {
      const first = target.entities[0];
      if (first !== undefined) {
        const suffix = target.entities.length > 1 ? ` +${target.entities.length - 1}` : "";
        return `${location.file} · ${first}${suffix}`;
      }
      return target.focus !== undefined
        ? `${location.file} · ${target.focus.component}`
        : location.file;
    }
    case "cell": {
      if (target.rowId !== undefined && target.column !== undefined) {
        return `${location.file} · ${target.rowId} (${target.column})`;
      }
      const detail = target.rowId ?? target.column;
      return detail !== undefined ? `${location.file} · ${detail}` : location.file;
    }
  }
}

/** Pure bounded navigation history stack supporting coalescing, anchor refresh, and path rewrites. */
export class NavigationHistory {
  readonly #now: () => number;
  readonly #maxEntries: number;
  readonly #codeLineLeapThreshold: number;
  readonly #coalesceWindowMs: number;
  readonly #visualUpgradeWindowMs: number;
  #entries: NavigationEntry[] = [];
  #cursor = -1;
  #nextId = 1;

  constructor(options: NavigationHistoryOptions = {}) {
    this.#now = options.now ?? (() => Date.now());
    this.#maxEntries = Math.max(1, Math.floor(options.maxEntries ?? 100));
    this.#codeLineLeapThreshold = Math.max(1, Math.floor(options.codeLineLeapThreshold ?? 10));
    this.#coalesceWindowMs = Math.max(0, options.coalesceWindowMs ?? 400);
    this.#visualUpgradeWindowMs = Math.max(0, options.visualUpgradeWindowMs ?? 150);
  }

  get state(): NavigationHistoryState {
    return { entries: this.#entries, cursor: this.#cursor };
  }

  get canGoBack(): boolean {
    return this.#cursor > 0;
  }

  get canGoForward(): boolean {
    return this.#cursor >= 0 && this.#cursor < this.#entries.length - 1;
  }

  current(): NavigationEntry | null {
    return this.#cursor >= 0 ? (this.#entries[this.#cursor] ?? null) : null;
  }

  peekBack(): NavigationEntry | null {
    return this.canGoBack ? (this.#entries[this.#cursor - 1] ?? null) : null;
  }

  peekForward(): NavigationEntry | null {
    return this.canGoForward ? (this.#entries[this.#cursor + 1] ?? null) : null;
  }

  peekAt(index: number): NavigationEntry | null {
    return index >= 0 && index < this.#entries.length ? (this.#entries[index] ?? null) : null;
  }

  indexOf(entryId: number): number {
    return this.#entries.findIndex((entry) => entry.id === entryId);
  }

  commitCursor(entryId: number): NavigationEntry | null {
    const idx = this.indexOf(entryId);
    if (idx < 0) return null;
    this.#cursor = idx;
    return this.#entries[idx] ?? null;
  }

  back(): NavigationEntry | null {
    if (!this.canGoBack) return null;
    this.#cursor -= 1;
    return this.#entries[this.#cursor] ?? null;
  }

  forward(): NavigationEntry | null {
    if (!this.canGoForward) return null;
    this.#cursor += 1;
    return this.#entries[this.#cursor] ?? null;
  }

  /**
   * Seeds index `0` when the stack is empty (`reason: "seed"`), or refreshes the active entry's
   * intra-document position/selection in place without truncating any forward branch.
   */
  updateCurrentInPlace(anchor: NavigationLocation): NavigationEntry | null {
    const loc = normalizeLocation(anchor);
    if (this.#entries.length === 0 || this.#cursor < 0) {
      const seeded: NavigationEntry = {
        id: this.#nextId++,
        location: loc,
        timestamp: this.#now(),
        reason: "seed",
      };
      this.#entries = [seeded];
      this.#cursor = 0;
      return seeded;
    }
    const cur = this.#entries[this.#cursor]!;
    if (!isSameDocumentAnchor(cur.location, loc)) return null;
    const updated: NavigationEntry = {
      ...cur,
      location: loc,
    };
    this.#entries = replaceAt(this.#entries, this.#cursor, updated);
    return updated;
  }

  push(location: NavigationLocation, reason: NavigationRecordReason): NavigationEntry {
    const loc = normalizeLocation(location);
    const timestamp = this.#now();

    if (this.#entries.length === 0 || this.#cursor < 0) {
      const entry: NavigationEntry = {
        id: this.#nextId++,
        location: loc,
        timestamp,
        reason,
      };
      this.#entries = [entry];
      this.#cursor = 0;
      return entry;
    }

    const cur = this.#entries[this.#cursor]!;

    if (locationsEquivalent(cur.location, loc)) {
      const updated: NavigationEntry = {
        ...cur,
        location: loc,
        timestamp,
      };
      this.#entries = replaceAt(this.#entries, this.#cursor, updated);
      return updated;
    }

    if (
      this.#cursor === this.#entries.length - 1 &&
      cur.location.mode === "visual" &&
      cur.location.kind === "document" &&
      cur.location.target.kind === "none" &&
      loc.mode === "visual" &&
      loc.kind === "document" &&
      cur.location.file === loc.file &&
      loc.target.kind !== "none" &&
      timestamp - cur.timestamp >= 0 &&
      timestamp - cur.timestamp <= this.#visualUpgradeWindowMs
    ) {
      const collapsed = this.#collapseRedundantTip(loc, timestamp);
      if (collapsed !== null) return collapsed;
      const upgraded: NavigationEntry = {
        ...cur,
        location: loc,
        timestamp,
      };
      this.#entries = replaceAt(this.#entries, this.#cursor, upgraded);
      return upgraded;
    }

    if (
      reason === "cursor-leap" &&
      cur.location.mode === "code" &&
      cur.location.kind === "file" &&
      loc.mode === "code" &&
      loc.kind === "file" &&
      cur.location.file === loc.file
    ) {
      const lineDelta = Math.abs(loc.line - cur.location.line);
      if (lineDelta < this.#codeLineLeapThreshold) {
        const updated: NavigationEntry = {
          ...cur,
          location: loc,
        };
        this.#entries = replaceAt(this.#entries, this.#cursor, updated);
        return updated;
      }
      if (
        this.#cursor === this.#entries.length - 1 &&
        cur.reason === "cursor-leap" &&
        timestamp - cur.timestamp >= 0 &&
        timestamp - cur.timestamp < this.#coalesceWindowMs
      ) {
        const collapsed = this.#collapseRedundantTip(loc, timestamp);
        if (collapsed !== null) return collapsed;
        const replaced: NavigationEntry = {
          id: this.#nextId++,
          location: loc,
          timestamp,
          reason,
        };
        this.#entries = replaceAt(this.#entries, this.#cursor, replaced);
        return replaced;
      }
    }

    const entry: NavigationEntry = {
      id: this.#nextId++,
      location: loc,
      timestamp,
      reason,
    };
    let nextEntries = this.#entries.slice(0, this.#cursor + 1);
    nextEntries.push(entry);
    if (nextEntries.length > this.#maxEntries) {
      nextEntries = nextEntries.slice(nextEntries.length - this.#maxEntries);
    }
    this.#entries = nextEntries;
    this.#cursor = nextEntries.length - 1;
    return entry;
  }

  rewritePaths(from: string, to: string): void {
    const normalizedFrom = trimTrailingSlashes(from);
    const normalizedTo = trimTrailingSlashes(to);
    if (normalizedFrom === "" || normalizedFrom === normalizedTo || this.#entries.length === 0) {
      return;
    }
    const rewritten = this.#entries.map((entry) => {
      const nextFile = rewriteFilePath(entry.location.file, normalizedFrom, normalizedTo);
      if (nextFile === entry.location.file) return entry;
      return {
        ...entry,
        location: { ...entry.location, file: nextFile },
      };
    });
    this.#commitFiltered(rewritten, this.#cursor);
  }

  removePaths(path: string): void {
    const normalizedPath = trimTrailingSlashes(path);
    if (normalizedPath === "" || this.#entries.length === 0) return;
    const prefix = `${normalizedPath}/`;
    this.#filterEntries(
      (entry) => entry.location.file !== normalizedPath && !entry.location.file.startsWith(prefix),
    );
  }

  prune(entryId: number): void {
    if (this.#entries.length === 0) return;
    this.#filterEntries((entry) => entry.id !== entryId);
  }

  #collapseRedundantTip(loc: NavigationLocation, timestamp: number): NavigationEntry | null {
    if (this.#cursor <= 0) return null;
    const prevIndex = this.#cursor - 1;
    const prev = this.#entries[prevIndex]!;
    if (!locationsEquivalent(prev.location, loc)) return null;
    const refreshed: NavigationEntry = {
      ...prev,
      location: loc,
      timestamp,
    };
    this.#entries = replaceAt(this.#entries.slice(0, this.#cursor), prevIndex, refreshed);
    this.#cursor = prevIndex;
    return refreshed;
  }

  #filterEntries(keep: (entry: NavigationEntry) => boolean): void {
    const survived: NavigationEntry[] = [];
    let targetIndex = -1;
    for (let i = 0; i < this.#entries.length; i++) {
      const entry = this.#entries[i]!;
      if (!keep(entry)) continue;
      survived.push(entry);
      if (i <= this.#cursor) {
        targetIndex = survived.length - 1;
      }
    }
    if (survived.length > 0 && targetIndex === -1) {
      targetIndex = 0;
    }
    this.#commitFiltered(survived, targetIndex);
  }

  #commitFiltered(entries: readonly NavigationEntry[], targetIndex: number): void {
    if (entries.length === 0) {
      this.#entries = [];
      this.#cursor = -1;
      return;
    }
    const clampedTarget = Math.max(0, Math.min(targetIndex, entries.length - 1));
    const collapsed: NavigationEntry[] = [];
    let nextCursor = 0;
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]!;
      const prev = collapsed[collapsed.length - 1];
      if (prev && locationsEquivalent(prev.location, entry.location)) {
        if (i === clampedTarget) {
          collapsed[collapsed.length - 1] = entry;
          nextCursor = collapsed.length - 1;
        }
        continue;
      }
      collapsed.push(entry);
      if (i === clampedTarget) {
        nextCursor = collapsed.length - 1;
      }
    }
    this.#entries = collapsed;
    this.#cursor = nextCursor;
  }
}
