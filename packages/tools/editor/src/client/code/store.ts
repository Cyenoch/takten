import type { ManagedEditOwner } from "@takten/session";

import type { CodeTreeDelta, CodeTreeEntry } from "../../codeRoutes";
import type { GitDiffMode, GitRepoState } from "../../git";
import { Store } from "../store";

export interface CodeDiffView {
  readonly file: string;
  readonly mode: GitDiffMode;
  readonly languageId: string;
  readonly originalLabel: string;
  readonly modifiedLabel: string;
  readonly originalText: string;
  readonly modifiedText: string;
  readonly originalBinary: boolean;
  readonly modifiedBinary: boolean;
  readonly truncated: boolean;
}

export type GitStatusLoadState =
  | { readonly kind: "idle" }
  | { readonly kind: "loading"; readonly previous?: GitRepoState }
  | { readonly kind: "ready"; readonly repo: GitRepoState }
  | { readonly kind: "error"; readonly message: string; readonly previous?: GitRepoState };

export type WorkspaceViewMode = "visual" | "code";
export type CodeReadOnlyReason = "policy" | "visual-dirty" | "other-tab" | "binary";

export interface CodeTabConflict {
  readonly diskText: string | null;
  readonly baseHash: string | null;
}

export interface CodeRevealTarget {
  readonly line: number;
  readonly column: number;
  readonly seq: number;
}

export interface CodeFilesRevealRequest {
  readonly path: string;
  readonly seq: number;
}

/**
 * Explicit discriminated lifecycle state for a code tab's path binding:
 * - `"none"`: normal tab bound to `tab.file`.
 * - `"pending_migration"`: disk rename (`fromPath -> toPath`) committed, but migrating the unsaved/in-flight
 *   draft into `toPath` was blocked (e.g. `toPath` read-only or closed); keeps the draft editable locally
 *   while strictly forbidding blind writes or LSP syncs back to the defunct `fromPath`.
 */
export type CodeTabMigrationState =
  | { readonly status: "none" }
  | {
      readonly status: "pending_migration";
      readonly fromPath: string;
      readonly toPath: string;
      readonly reason: string;
      readonly forwardedTargetText?: string;
    };

export const NO_TAB_MIGRATION: CodeTabMigrationState = { status: "none" };

export interface CodeTab {
  readonly file: string;
  readonly languageId: string;
  readonly text: string;
  /** Baseline disk text used to clear `dirty` when local edits undo back to saved content. */
  readonly savedText?: string;
  readonly baseHash: string;
  readonly hasBom?: boolean;
  readonly version: number;
  readonly savedVersion: number;
  readonly confirmedServerVersion?: number;
  readonly dirty: boolean;
  readonly readOnly: boolean;
  readonly readOnlyReason?: CodeReadOnlyReason;
  readonly access: "rw" | "ro";
  readonly ownerSessionId: string;
  readonly managed: boolean;
  readonly managedOwner?: ManagedEditOwner;
  readonly binary?: boolean;
  readonly conflict?: CodeTabConflict;
  readonly supersededNotice?: boolean;
  readonly saving?: boolean;
  readonly pendingReveal?: CodeRevealTarget;
  readonly focusSeq?: number;
  readonly openEpoch?: number;
  readonly migration: CodeTabMigrationState;
}

export type CodeTabInit = Omit<CodeTab, "migration"> & {
  readonly migration?: CodeTabMigrationState;
};

export interface CodeWorkspaceState {
  readonly mode: WorkspaceViewMode;
  readonly tabs: readonly CodeTab[];
  readonly activeFile: string | null;
  readonly activeDiff: CodeDiffView | null;
  readonly tree: readonly CodeTreeEntry[];
  readonly treeLoading: boolean;
  readonly treeLoaded: boolean;
  readonly gitStatus: GitStatusLoadState;
  readonly wsStatus: "connecting" | "open" | "offline";
  readonly lspGeneration: number;
  readonly sessionId: string;
  readonly statusMessage: string | null;
  readonly pendingFilesReveal: CodeFilesRevealRequest | null;
}

export function inferLanguageId(file: string): string {
  const lower = file.toLowerCase();
  if (
    lower.endsWith(".ts") ||
    lower.endsWith(".mts") ||
    lower.endsWith(".cts") ||
    lower.endsWith(".tsx")
  ) {
    return "typescript";
  }
  if (
    lower.endsWith(".js") ||
    lower.endsWith(".mjs") ||
    lower.endsWith(".cjs") ||
    lower.endsWith(".jsx")
  ) {
    return "javascript";
  }
  if (
    lower.endsWith(".json") ||
    lower.endsWith(".jsonc") ||
    lower.endsWith(".scene") ||
    lower.endsWith(".prefab") ||
    lower.endsWith(".messages")
  ) {
    return "json";
  }
  if (lower.endsWith(".csv")) return "csv";
  if (lower.endsWith(".md") || lower.endsWith(".markdown")) return "markdown";
  if (lower.endsWith(".css")) return "css";
  if (lower.endsWith(".html") || lower.endsWith(".htm")) return "html";
  return "plaintext";
}

export function isCodeEditableExtension(file: string): boolean {
  return /\.(?:[cm]?[tj]sx?|jsonc?|md|markdown|css|html?|txt|yml|yaml|toml|glsl|wgsl|csv|scene|prefab|messages)$/i.test(
    file,
  );
}

/**
 * Computes whether `fullText` represents an unsaved edit relative to the tab's saved baseline.
 * Without a verified baseline (`savedText === undefined`), or while a conflict / pending migration
 * exists, keeps `dirty: true` rather than falsely clearing unsaved state.
 */
export function isTabTextDirty(
  tab: Pick<CodeTab, "savedText" | "conflict" | "migration">,
  fullText: string,
): boolean {
  if (tab.conflict !== undefined || tab.migration.status !== "none") return true;
  if (tab.savedText === undefined) return true;
  return fullText !== tab.savedText;
}

/**
 * Pure synchronous client state store for the built-in code workspace.
 * Keeps local unsaved buffers across WS disconnects and tracks per-tab versions/conflicts/access.
 */
export class CodeWorkspaceStore extends Store<CodeWorkspaceState> {
  private revealSeq = 0;
  private focusSeqCounter = 0;
  private filesRevealSeq = 0;
  private tabOpenEpoch = 0;

  constructor() {
    super({
      mode: "visual",
      tabs: [],
      activeFile: null,
      activeDiff: null,
      tree: [],
      treeLoading: false,
      treeLoaded: false,
      gitStatus: { kind: "idle" },
      wsStatus: "connecting",
      lspGeneration: 0,
      sessionId: "",
      statusMessage: null,
      pendingFilesReveal: null,
    });
  }

  get activeTab(): CodeTab | null {
    const { activeFile, tabs } = this.state;
    if (activeFile === null) return null;
    return tabs.find((tab) => tab.file === activeFile) ?? null;
  }

  tabOf(file: string): CodeTab | undefined {
    return this.state.tabs.find((tab) => tab.file === file);
  }

  hasDirtyDrafts(): boolean {
    return this.state.tabs.some((tab) => tab.dirty);
  }

  setMode(mode: WorkspaceViewMode): void {
    if (this.state.mode === mode) return;
    this.set({ mode });
  }

  toggleMode(): void {
    this.setMode(this.state.mode === "code" ? "visual" : "code");
  }

  upsertTab(tab: CodeTabInit, activate = true): void {
    const existing = this.state.tabs.find((t) => t.file === tab.file);
    const normalized: CodeTab = {
      ...tab,
      ...(tab.savedText === undefined && !tab.dirty && !tab.binary ? { savedText: tab.text } : {}),
      openEpoch: existing?.openEpoch ?? tab.openEpoch ?? ++this.tabOpenEpoch,
      migration: tab.migration ?? NO_TAB_MIGRATION,
    };
    const tabs = existing
      ? this.state.tabs.map((t) => (t.file === normalized.file ? normalized : t))
      : [...this.state.tabs, normalized];
    this.set({
      tabs,
      ...(activate ? { activeFile: normalized.file } : {}),
    });
  }

  patchTab(file: string, patch: Partial<CodeTab>): void {
    if (!this.state.tabs.some((t) => t.file === file)) return;
    this.set({
      tabs: this.state.tabs.map((t) => (t.file === file ? { ...t, ...patch } : t)),
    });
  }

  removeTab(file: string): void {
    const idx = this.state.tabs.findIndex((t) => t.file === file);
    if (idx < 0) return;
    const tabs = this.state.tabs.filter((t) => t.file !== file);
    const activeFile =
      this.state.activeFile === file
        ? (tabs[Math.min(idx, tabs.length - 1)]?.file ?? null)
        : this.state.activeFile;
    this.set({ tabs, activeFile });
  }

  setActiveFile(file: string | null): void {
    if (this.state.activeFile === file && this.state.activeDiff === null) return;
    this.set({ activeFile: file, activeDiff: null });
  }

  setActiveDiff(diff: CodeDiffView | null): void {
    if (this.state.activeDiff === diff) return;
    this.set({ activeDiff: diff });
  }

  requestReveal(file: string, line: number, column = 1): void {
    const seq = ++this.revealSeq;
    this.patchTab(file, { pendingReveal: { line, column, seq } });
  }

  requestFocus(file: string): number {
    const seq = ++this.focusSeqCounter;
    this.patchTab(file, { focusSeq: seq });
    return seq;
  }

  requestFilesReveal(path: string): number {
    const seq = ++this.filesRevealSeq;
    this.set({ pendingFilesReveal: { path, seq } });
    return seq;
  }

  acknowledgeFilesReveal(seq: number): void {
    if (this.state.pendingFilesReveal?.seq !== seq) return;
    this.set({ pendingFilesReveal: null });
  }

  applyTree(entries: readonly CodeTreeEntry[]): void {
    this.set({ tree: entries, treeLoading: false, treeLoaded: true });
  }

  /** Marks whether a refresh is needed after tree changes. */
  hasRelevantTreeDelta(delta: CodeTreeDelta): boolean {
    return delta.added.length > 0 || delta.removed.length > 0 || delta.changed.length > 0;
  }
}
