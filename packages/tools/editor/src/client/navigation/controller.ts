import type { GitDiffMode } from "../../git";
import type { WorkspaceViewMode } from "../code/store";
import type { CodeNavigationHooks } from "../code/lspBridge";
import type {
  EditorNavigationOrigin,
  EditorNavigationRecorder,
  OpenDocument,
  UiState,
} from "../editor";
import { t } from "../messages";
import { Store } from "../store";
import {
  describeNavigationLocation,
  NavigationHistory,
  type NavigationEntry,
  type NavigationHistoryOptions,
  type NavigationLocation,
  type NavigationPlaybackState,
  type NavigationRecordReason,
  type VisualDocumentTarget,
} from "./model";

export interface LiveCodeCursor {
  readonly file: string;
  readonly line: number;
  readonly column: number;
}

export interface NavigationEditorHost {
  readonly ui: {
    readonly state: Pick<UiState, "file" | "selection" | "focus">;
  };
  readonly connection: {
    readonly state: {
      readonly assets: readonly string[];
    };
  };
  readonly document: OpenDocument;
  readonly notices: {
    add(notice: {
      readonly title: string;
      readonly description?: string;
      readonly type?: "done";
      readonly timeout?: number;
    }): unknown;
  };
  canOpen(file: string): boolean;
  assetPathOf(file: string): string | null;
  open(file: string, options?: { readonly recordHistory?: boolean }): void;
  goTo(
    file: string,
    entities: readonly string[],
    focus?: UiState["focus"],
    options?: { readonly recordHistory?: boolean },
  ): void;
  focusCell(
    file: string,
    rowId?: string,
    column?: string,
    options?: { readonly recordHistory?: boolean },
  ): void;
  focusAsset(file: string, options?: { readonly recordHistory?: boolean }): void;
}

export interface NavigationCodeHost {
  readonly store: {
    readonly state: {
      readonly mode: WorkspaceViewMode;
      readonly activeFile: string | null;
      readonly activeDiff: { readonly file: string; readonly mode: GitDiffMode } | null;
    };
    setMode(mode: WorkspaceViewMode): void;
    tabOf?(file: string): unknown;
  };
  enterCodeMode(): void;
  handoffCleanManagedTabs(): Promise<void>;
  openFile(
    file: string,
    options?: {
      readonly line?: number;
      readonly column?: number;
      readonly forceReadOnly?: boolean;
      readonly switchMode?: boolean;
      readonly activate?: boolean;
      readonly recordHistory?: boolean;
      readonly signal?: AbortSignal;
    },
  ): Promise<void>;
  openGitDiff(
    file: string,
    mode?: GitDiffMode,
    options?: {
      readonly recordHistory?: boolean;
      readonly signal?: AbortSignal;
    },
  ): Promise<void>;
}

export interface NavigationControllerOptions {
  readonly editor: NavigationEditorHost;
  readonly codeBridge: NavigationCodeHost;
  readonly history?: NavigationHistoryOptions;
}

export interface NavigationSnapshot {
  readonly entries: readonly NavigationEntry[];
  readonly cursor: number;
  readonly canGoBack: boolean;
  readonly canGoForward: boolean;
  readonly peekBack: NavigationEntry | null;
  readonly peekForward: NavigationEntry | null;
}

function buildVisualTarget(
  selection: readonly string[],
  focus: UiState["focus"],
): VisualDocumentTarget {
  if (selection.length === 0) return { kind: "none" };
  return {
    kind: "entities",
    entities: selection,
    ...(focus !== null ? { focus } : {}),
  };
}

function trimTrailingSlashes(path: string): string {
  return path.replace(/\/+$/, "");
}

function rewritePath(file: string, from: string, to: string): string {
  if (file === from) return to;
  const prefix = `${from}/`;
  if (!file.startsWith(prefix)) return file;
  const rest = file.slice(prefix.length);
  return to === "" ? rest : `${to}/${rest}`;
}

/**
 * Coordinates workspace-wide back/forward navigation across visual documents, assets,
 * code files, and git diffs using an explicit discriminated playback state machine.
 */
export class NavigationController implements EditorNavigationRecorder, CodeNavigationHooks {
  private readonly history: NavigationHistory;
  private playbackState: NavigationPlaybackState = { phase: "idle" };
  private nextToken = 0;
  private disposed = false;
  private liveCursorGetter: (() => LiveCodeCursor | null) | null = null;
  private readonly lastCodePositions = new Map<
    string,
    { readonly line: number; readonly column: number }
  >();
  readonly store: Store<NavigationSnapshot>;

  constructor(private readonly deps: NavigationControllerOptions) {
    this.history = new NavigationHistory(deps.history);
    this.store = new Store<NavigationSnapshot>(this.makeSnapshot());
  }

  get playback(): NavigationPlaybackState {
    return this.playbackState;
  }

  get canGoBack(): boolean {
    return this.history.canGoBack;
  }

  get canGoForward(): boolean {
    return this.history.canGoForward;
  }

  get peekBack(): NavigationEntry | null {
    return this.history.peekBack();
  }

  get peekForward(): NavigationEntry | null {
    return this.history.peekForward();
  }

  registerLiveCodeCursorGetter(getter: () => LiveCodeCursor | null): () => void {
    this.liveCursorGetter = getter;
    return () => {
      if (this.liveCursorGetter === getter) {
        this.liveCursorGetter = null;
      }
    };
  }

  record(
    location: NavigationLocation,
    reason: NavigationRecordReason,
    options?: { readonly captureOrigin?: boolean },
  ): void {
    if (this.disposed) return;
    if (this.playbackState.phase === "restoring") {
      this.cancelRestore();
    }
    if (options?.captureOrigin !== false) {
      this.captureOriginAnchor();
    }
    if (location.mode === "code" && location.kind === "file") {
      this.lastCodePositions.set(location.file, { line: location.line, column: location.column });
    }
    this.history.push(location, reason);
    this.syncSnapshot();
  }

  recordModeSwitch(nextMode?: WorkspaceViewMode): void {
    if (this.disposed) return;
    const { codeBridge, editor } = this.deps;
    const currentMode = codeBridge.store.state.mode;
    const targetMode: WorkspaceViewMode = nextMode ?? (currentMode === "code" ? "visual" : "code");
    if (targetMode === currentMode) return;

    if (this.playbackState.phase === "restoring") {
      this.cancelRestore();
    }
    this.captureOriginAnchor();

    if (targetMode === "visual") {
      void codeBridge.handoffCleanManagedTabs().catch(() => {});
      codeBridge.store.setMode("visual");
      const visualFile = editor.ui.state.file;
      if (visualFile !== null) {
        const { selection, focus } = editor.ui.state;
        this.history.push(
          {
            mode: "visual",
            kind: "document",
            file: visualFile,
            target: buildVisualTarget(selection, focus),
          },
          "mode-switch",
        );
      }
    } else {
      codeBridge.enterCodeMode();
      const { activeDiff, activeFile } = codeBridge.store.state;
      if (activeDiff !== null) {
        this.history.push(
          {
            mode: "code",
            kind: "diff",
            file: activeDiff.file,
            diffMode: activeDiff.mode,
          },
          "mode-switch",
        );
      } else if (activeFile !== null) {
        const pos = this.resolveCodePosition(activeFile);
        this.history.push(
          {
            mode: "code",
            kind: "file",
            file: activeFile,
            line: pos.line,
            column: pos.column,
          },
          "mode-switch",
        );
      }
    }
    this.syncSnapshot();
  }

  captureBeforeNavigation(): void {
    if (this.disposed) return;
    if (this.playbackState.phase === "restoring") {
      this.cancelRestore();
      this.syncSnapshot();
      return;
    }
    this.captureOriginAnchor();
    this.syncSnapshot();
  }

  captureCodeOrigin(file: string, line: number, column: number): void {
    if (this.disposed || this.playbackState.phase === "restoring") return;
    const normalized = {
      line: Math.max(1, Math.floor(line)),
      column: Math.max(1, Math.floor(column)),
    };
    this.lastCodePositions.set(file, normalized);
    this.history.updateCurrentInPlace({
      mode: "code",
      kind: "file",
      file,
      line: normalized.line,
      column: normalized.column,
    });
    this.syncSnapshot();
  }

  onCodeCursorPosition(file: string, line: number, column: number): void {
    if (this.disposed || this.playbackState.phase === "restoring") return;
    const normalized = {
      line: Math.max(1, Math.floor(line)),
      column: Math.max(1, Math.floor(column)),
    };
    this.lastCodePositions.set(file, normalized);
    this.history.push(
      {
        mode: "code",
        kind: "file",
        file,
        line: normalized.line,
        column: normalized.column,
      },
      "cursor-leap",
    );
    this.syncSnapshot();
  }

  onCodeFileOpened(
    file: string,
    options?: { readonly line?: number; readonly column?: number },
  ): void {
    if (this.disposed) return;
    if (options?.line !== undefined) {
      this.record(
        {
          mode: "code",
          kind: "file",
          file,
          line: options.line,
          column: options.column ?? 1,
        },
        "explicit-jump",
        { captureOrigin: false },
      );
      return;
    }
    const pos = this.resolveCodePosition(file);
    this.record(
      {
        mode: "code",
        kind: "file",
        file,
        line: pos.line,
        column: pos.column,
      },
      "file-switch",
      { captureOrigin: false },
    );
  }

  onCodeDiffOpened(file: string, diffMode: GitDiffMode): void {
    if (this.disposed) return;
    this.record(
      {
        mode: "code",
        kind: "diff",
        file,
        diffMode,
      },
      "file-switch",
      { captureOrigin: false },
    );
  }

  recordCodeTabSwitch(file: string): void {
    if (this.disposed) return;
    if (this.playbackState.phase === "restoring") {
      this.cancelRestore();
    }
    this.captureOriginAnchor();
    const pos = this.resolveCodePosition(file);
    this.history.push(
      {
        mode: "code",
        kind: "file",
        file,
        line: pos.line,
        column: pos.column,
      },
      "file-switch",
    );
    this.syncSnapshot();
  }

  onVisualOpen(
    file: string,
    target: VisualDocumentTarget,
    reason: "file-switch" | "explicit-jump",
    before: EditorNavigationOrigin,
  ): void {
    if (this.disposed) return;
    const cur = this.history.current();
    if (
      cur !== null &&
      cur.location.mode === "visual" &&
      cur.location.kind === "document" &&
      cur.location.file === file &&
      target.kind === "none" &&
      reason === "file-switch"
    ) {
      return;
    }
    if (this.playbackState.phase === "restoring") {
      this.cancelRestore();
    }
    this.captureOriginAnchor(before, file, target);
    this.history.push(
      {
        mode: "visual",
        kind: "document",
        file,
        target,
      },
      reason,
    );
    this.syncSnapshot();
  }

  onVisualAssetFocus(file: string, before: EditorNavigationOrigin): void {
    if (this.disposed) return;
    if (this.playbackState.phase === "restoring") {
      this.cancelRestore();
    }
    this.captureOriginAnchor(before);
    this.history.push(
      {
        mode: "visual",
        kind: "asset",
        file,
      },
      "explicit-jump",
    );
    this.syncSnapshot();
  }

  onPathsRenamed(from: string, to: string): void {
    if (this.disposed) return;
    const normalizedFrom = trimTrailingSlashes(from);
    const normalizedTo = trimTrailingSlashes(to);
    if (normalizedFrom !== "" && normalizedFrom !== normalizedTo) {
      const updates: [string, { readonly line: number; readonly column: number }][] = [];
      for (const [file, pos] of this.lastCodePositions) {
        const nextFile = rewritePath(file, normalizedFrom, normalizedTo);
        if (nextFile !== file) {
          this.lastCodePositions.delete(file);
          updates.push([nextFile, pos]);
        }
      }
      for (const [nextFile, pos] of updates) {
        this.lastCodePositions.set(nextFile, pos);
      }
    }
    this.history.rewritePaths(from, to);
    this.syncSnapshot();
  }

  onPathsDeleted(path: string): void {
    if (this.disposed) return;
    const normalized = trimTrailingSlashes(path);
    if (normalized !== "") {
      const prefix = `${normalized}/`;
      for (const file of this.lastCodePositions.keys()) {
        if (file === normalized || file.startsWith(prefix)) {
          this.lastCodePositions.delete(file);
        }
      }
    }
    this.history.removePaths(path);
    this.syncSnapshot();
  }

  async back(): Promise<boolean> {
    return this.navigate("back");
  }

  async forward(): Promise<boolean> {
    return this.navigate("forward");
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.cancelRestore();
    this.liveCursorGetter = null;
    this.lastCodePositions.clear();
    this.syncSnapshot();
  }

  private async navigate(direction: "back" | "forward"): Promise<boolean> {
    if (this.disposed) return false;
    const step = direction === "back" ? -1 : 1;
    const activeTargetIdx =
      this.playbackState.phase === "restoring" && this.playbackState.direction === direction
        ? this.history.indexOf(this.playbackState.targetEntryId)
        : -1;
    const startCursor = activeTargetIdx >= 0 ? activeTargetIdx : this.history.state.cursor;
    let candidate = this.history.peekAt(startCursor + step);
    if (!candidate) return false;

    if (this.playbackState.phase === "restoring") {
      this.cancelRestore();
    } else {
      this.captureOriginAnchor();
    }

    const token = ++this.nextToken;
    const abort = new AbortController();

    try {
      while (candidate) {
        if (this.disposed || abort.signal.aborted) {
          return false;
        }
        this.playbackState = {
          phase: "restoring",
          token,
          direction,
          targetEntryId: candidate.id,
          abort,
        };
        this.syncSnapshot();

        const outcome = await this.restoreEntry(candidate, abort.signal);
        if (this.disposed || !this.isCurrentRestore(token, abort)) {
          return false;
        }
        if (outcome === "restored") {
          this.history.commitCursor(candidate.id);
          this.syncSnapshot();
          return true;
        }
        if (outcome === "superseded") {
          return false;
        }

        this.deps.editor.notices.add({
          title: t.navigate.skippedMissing(describeNavigationLocation(candidate.location)),
          timeout: 3500,
        });

        this.history.prune(candidate.id);
        this.syncSnapshot();
        candidate = this.history.peekAt(this.history.state.cursor + step);
      }
      return false;
    } finally {
      if (this.playbackState.phase === "restoring" && this.playbackState.token === token) {
        this.playbackState = { phase: "idle" };
      }
      this.syncSnapshot();
    }
  }

  private async restoreEntry(
    entry: NavigationEntry,
    signal: AbortSignal,
  ): Promise<"restored" | "superseded" | "missing"> {
    const { location } = entry;
    const { editor, codeBridge } = this.deps;

    if (location.mode === "code") {
      try {
        if (location.kind === "file") {
          await codeBridge.openFile(location.file, {
            line: location.line,
            column: location.column,
            switchMode: true,
            activate: true,
            recordHistory: false,
            signal,
          });
          if (signal.aborted || this.disposed) return "superseded";
          const codeState = codeBridge.store.state;
          if (
            codeState.mode !== "code" ||
            codeState.activeFile !== location.file ||
            (typeof codeBridge.store.tabOf === "function" &&
              codeBridge.store.tabOf(location.file) === undefined)
          ) {
            return "superseded";
          }
          return "restored";
        }
        await codeBridge.openGitDiff(location.file, location.diffMode, {
          recordHistory: false,
          signal,
        });
        if (signal.aborted || this.disposed) return "superseded";
        const codeState = codeBridge.store.state;
        if (
          codeState.mode !== "code" ||
          codeState.activeDiff?.file !== location.file ||
          codeState.activeDiff.mode !== location.diffMode
        ) {
          return "superseded";
        }
        return "restored";
      } catch {
        return signal.aborted || this.disposed ? "superseded" : "missing";
      }
    }

    if (location.kind === "asset") {
      if (!this.canOpenAsset(location.file)) return "missing";
      this.enterVisualModeWithHandoff();
      editor.focusAsset(location.file, { recordHistory: false });
      return "restored";
    }

    if (!editor.canOpen(location.file)) return "missing";
    this.enterVisualModeWithHandoff();

    const { target } = location;
    switch (target.kind) {
      case "none":
        editor.open(location.file, { recordHistory: false });
        return "restored";
      case "entities":
        editor.goTo(location.file, target.entities, target.focus ?? null, {
          recordHistory: false,
        });
        return "restored";
      case "cell":
        editor.focusCell(location.file, target.rowId, target.column, { recordHistory: false });
        return "restored";
    }
  }

  private enterVisualModeWithHandoff(): void {
    const { codeBridge } = this.deps;
    if (codeBridge.store.state.mode === "code") {
      void codeBridge.handoffCleanManagedTabs().catch(() => {});
      codeBridge.store.setMode("visual");
    }
  }

  private canOpenAsset(file: string): boolean {
    const { assets } = this.deps.editor.connection.state;
    const rel = this.deps.editor.assetPathOf(file);
    return assets.includes(file) || (rel !== null && assets.includes(rel));
  }

  private isCurrentRestore(token: number, abort: AbortController): boolean {
    return (
      this.playbackState.phase === "restoring" &&
      this.playbackState.token === token &&
      !abort.signal.aborted
    );
  }

  private cancelRestore(): void {
    if (this.playbackState.phase !== "restoring") return;
    const active = this.playbackState;
    this.playbackState = { phase: "idle" };
    active.abort.abort();
  }

  private resolveCodePosition(file: string): { readonly line: number; readonly column: number } {
    const live = this.liveCursorGetter?.();
    if (live && live.file === file) {
      const normalized = {
        line: Math.max(1, Math.floor(live.line)),
        column: Math.max(1, Math.floor(live.column)),
      };
      this.lastCodePositions.set(file, normalized);
      return normalized;
    }
    return this.lastCodePositions.get(file) ?? { line: 1, column: 1 };
  }

  private captureLiveCodeCursor(): boolean {
    const live = this.liveCursorGetter?.();
    if (!live) return false;
    const normalized = {
      line: Math.max(1, Math.floor(live.line)),
      column: Math.max(1, Math.floor(live.column)),
    };
    this.lastCodePositions.set(live.file, normalized);
    return (
      this.history.updateCurrentInPlace({
        mode: "code",
        kind: "file",
        file: live.file,
        line: normalized.line,
        column: normalized.column,
      }) !== null
    );
  }

  private captureOriginAnchor(
    visualOrigin?: EditorNavigationOrigin,
    nextFile?: string,
    nextTarget?: VisualDocumentTarget,
  ): void {
    const { codeBridge, editor } = this.deps;
    const codeState = codeBridge.store.state;
    const cur = this.history.current();

    if (visualOrigin === undefined && codeState.mode === "code") {
      if (codeState.activeDiff !== null) {
        this.history.updateCurrentInPlace({
          mode: "code",
          kind: "diff",
          file: codeState.activeDiff.file,
          diffMode: codeState.activeDiff.mode,
        });
        return;
      }
      if (codeState.activeFile !== null && !this.captureLiveCodeCursor()) {
        const pos = this.lastCodePositions.get(codeState.activeFile) ?? { line: 1, column: 1 };
        this.history.updateCurrentInPlace({
          mode: "code",
          kind: "file",
          file: codeState.activeFile,
          line: pos.line,
          column: pos.column,
        });
      }
      return;
    }

    if (cur !== null && cur.location.mode === "code") {
      this.captureLiveCodeCursor();
      return;
    }

    const origin = visualOrigin ?? {
      file: editor.ui.state.file,
      selection: editor.ui.state.selection,
      focus: editor.ui.state.focus,
    };
    if (origin.file === null) return;
    if (
      cur === null &&
      nextFile !== undefined &&
      origin.file === nextFile &&
      nextTarget !== undefined &&
      nextTarget.kind === "none"
    ) {
      return;
    }
    const canRefreshCurrent =
      cur === null ||
      (cur.location.mode === "visual" &&
        cur.location.kind === "document" &&
        cur.location.file === origin.file &&
        origin.selection.length > 0 &&
        cur.location.target.kind !== "cell");
    if (!canRefreshCurrent) return;

    this.history.updateCurrentInPlace({
      mode: "visual",
      kind: "document",
      file: origin.file,
      target: buildVisualTarget(origin.selection, origin.focus),
    });
  }

  private makeSnapshot(): NavigationSnapshot {
    const { entries, cursor } = this.history.state;
    return {
      entries,
      cursor,
      canGoBack: this.history.canGoBack,
      canGoForward: this.history.canGoForward,
      peekBack: this.history.peekBack(),
      peekForward: this.history.peekForward(),
    };
  }

  private syncSnapshot(): void {
    this.store.set(this.makeSnapshot());
  }
}
