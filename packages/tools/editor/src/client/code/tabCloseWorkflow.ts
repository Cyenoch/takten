import type { LoadDiskConflictResult } from "./lspBridge";
import type { CodeTab, CodeWorkspaceStore } from "./store";

export interface ClosePlan {
  readonly cleanToClose: readonly string[];
  readonly dirtyToPrompt: readonly string[];
}

/** Plans which tabs close immediately vs prompt for dirty confirmation in `"Close Others"`. */
export function planCloseOtherTabs(
  tabs: readonly Pick<CodeTab, "file" | "dirty">[],
  keepFile: string,
): ClosePlan {
  const others = tabs.filter((tab) => tab.file !== keepFile);
  return {
    cleanToClose: others.filter((tab) => !tab.dirty).map((tab) => tab.file),
    dirtyToPrompt: others.filter((tab) => tab.dirty).map((tab) => tab.file),
  };
}

/** Plans which tabs close immediately vs prompt for dirty confirmation in `"Close to the Right"`. */
export function planCloseTabsToRight(
  tabs: readonly Pick<CodeTab, "file" | "dirty">[],
  anchorFile: string,
): ClosePlan {
  const idx = tabs.findIndex((tab) => tab.file === anchorFile);
  if (idx < 0 || idx === tabs.length - 1) {
    return { cleanToClose: [], dirtyToPrompt: [] };
  }
  const right = tabs.slice(idx + 1);
  return {
    cleanToClose: right.filter((tab) => !tab.dirty).map((tab) => tab.file),
    dirtyToPrompt: right.filter((tab) => tab.dirty).map((tab) => tab.file),
  };
}

/** Plans which tabs can close immediately in `"Close Saved"`. */
export function planCloseSavedTabs(
  tabs: readonly Pick<CodeTab, "file" | "dirty">[],
): readonly string[] {
  return tabs.filter((tab) => !tab.dirty).map((tab) => tab.file);
}

export type CloseBatchKind = "single" | "others" | "right" | "saved";

export interface CloseOperationBatch {
  readonly opId: number;
  readonly kind: CloseBatchKind;
  readonly keepActiveFile?: string;
  readonly pendingFiles: readonly string[];
}

export type TabCloseWorkflowState =
  | { readonly phase: "idle" }
  | {
      readonly phase: "closing_clean";
      readonly op: CloseOperationBatch;
    }
  | {
      readonly phase: "prompting_dirty";
      readonly op: CloseOperationBatch;
      readonly file: string;
      readonly error: string | null;
    }
  | {
      readonly phase: "submitting_close";
      readonly op: CloseOperationBatch;
      readonly file: string;
      readonly mode: "save_and_close" | "discard_and_close";
    }
  | {
      readonly phase: "prompting_revert";
      readonly file: string;
      readonly error: string | null;
    }
  | {
      readonly phase: "submitting_revert";
      readonly file: string;
    };

export interface TabWorkflowReadResult {
  readonly text: string;
  readonly baseHash: string;
  readonly hasBom?: boolean;
}

export interface TabCloseWorkflowHost {
  readonly store: CodeWorkspaceStore;
  closeTab(file: string, options?: { readonly force?: boolean }): Promise<boolean>;
  saveFile(file: string): Promise<boolean>;
  loadDiskConflict(file: string): Promise<LoadDiskConflictResult | void>;
  readDiskFile(file: string): Promise<TabWorkflowReadResult>;
  applyRevertedText(file: string, text: string): void;
}

/**
 * Single-owner state machine governing code tab close batches, dirty close confirmation, and
 * confirmed destructive file reverts.
 */
export class TabCloseWorkflow {
  private current: TabCloseWorkflowState = { phase: "idle" };
  private nextOpId = 0;
  private activeOpId = 0;
  private revertToken = 0;
  private opNavigatedAway = false;
  private disposed = false;
  private readonly listeners = new Set<() => void>();
  private readonly storeUnsub: () => void;
  private lastActiveFile: string | null;
  private lastHasActiveDiff: boolean;

  constructor(private readonly host: TabCloseWorkflowHost) {
    const initial = host.store.state;
    this.lastActiveFile = initial.activeFile;
    this.lastHasActiveDiff = initial.activeDiff !== null;
    this.storeUnsub = host.store.subscribe(() => this.onStoreChanged());
  }

  get state(): TabCloseWorkflowState {
    return this.current;
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  dispose(): void {
    this.disposed = true;
    this.activeOpId = 0;
    this.revertToken += 1;
    this.opNavigatedAway = false;
    this.storeUnsub();
    this.listeners.clear();
  }

  private setState(next: TabCloseWorkflowState): void {
    if (this.disposed) return;
    this.current = next;
    for (const listener of this.listeners) listener();
  }

  private onStoreChanged(): void {
    if (this.disposed) return;
    const state = this.host.store.state;
    const nextTabFiles = new Set(state.tabs.map((t) => t.file));
    const hasDiff = state.activeDiff !== null;

    if (state.mode !== "code") {
      if (this.activeOpId !== 0 || this.current.phase !== "idle") {
        this.activeOpId = 0;
        this.revertToken += 1;
        this.opNavigatedAway = false;
        this.setState({ phase: "idle" });
      }
    } else if (this.activeOpId !== 0) {
      if (hasDiff && !this.lastHasActiveDiff) {
        this.opNavigatedAway = true;
      } else if (state.activeFile !== this.lastActiveFile) {
        const previousStillOpen =
          this.lastActiveFile === null || nextTabFiles.has(this.lastActiveFile);
        if (previousStillOpen) {
          this.opNavigatedAway = true;
        }
      }
    }

    this.lastActiveFile = state.activeFile;
    this.lastHasActiveDiff = hasDiff;
  }

  private isCodeModeActive(): boolean {
    return !this.disposed && this.host.store.state.mode === "code";
  }

  /** Reconciles open prompts when tabs change externally (e.g. closed or reverted elsewhere). */
  reconcileTabs(): void {
    if (!this.isCodeModeActive()) {
      if (this.activeOpId !== 0 || this.current.phase !== "idle") {
        this.activeOpId = 0;
        this.revertToken += 1;
        this.opNavigatedAway = false;
        this.setState({ phase: "idle" });
      }
      return;
    }
    const state = this.current;
    if (state.phase === "prompting_dirty") {
      const live = this.host.store.tabOf(state.file);
      if (!live || !live.dirty) {
        void this.drainBatch(state.op);
      }
      return;
    }
    if (state.phase === "prompting_revert") {
      const live = this.host.store.tabOf(state.file);
      if (!live || !live.dirty || live.binary || live.migration.status === "pending_migration") {
        this.setState({ phase: "idle" });
      }
    }
  }

  requestCloseTab(file: string): boolean {
    if (!this.isCodeModeActive() || this.current.phase !== "idle") return false;
    const tab = this.host.store.tabOf(file);
    if (!tab) return false;
    const opId = ++this.nextOpId;
    this.activeOpId = opId;
    this.opNavigatedAway = false;
    const op: CloseOperationBatch = { opId, kind: "single", pendingFiles: [file] };
    void this.drainBatch(op);
    return true;
  }

  requestCloseOthers(keepFile: string): boolean {
    if (!this.isCodeModeActive() || this.current.phase !== "idle") return false;
    const tabs = this.host.store.state.tabs;
    if (!tabs.some((t) => t.file === keepFile)) return false;
    const others = tabs.filter((t) => t.file !== keepFile).map((t) => t.file);
    if (others.length === 0) {
      if (this.host.store.state.activeFile !== keepFile) {
        this.host.store.setActiveFile(keepFile);
      }
      return true;
    }
    const opId = ++this.nextOpId;
    this.activeOpId = opId;
    this.opNavigatedAway = false;
    const op: CloseOperationBatch = {
      opId,
      kind: "others",
      keepActiveFile: keepFile,
      pendingFiles: others,
    };
    void this.drainBatch(op);
    return true;
  }

  requestCloseRight(anchorFile: string): boolean {
    if (!this.isCodeModeActive() || this.current.phase !== "idle") return false;
    const tabs = this.host.store.state.tabs;
    const idx = tabs.findIndex((t) => t.file === anchorFile);
    if (idx < 0 || idx >= tabs.length - 1) return false;
    const right = tabs.slice(idx + 1).map((t) => t.file);
    const opId = ++this.nextOpId;
    this.activeOpId = opId;
    this.opNavigatedAway = false;
    const op: CloseOperationBatch = { opId, kind: "right", pendingFiles: right };
    void this.drainBatch(op);
    return true;
  }

  requestCloseSaved(): boolean {
    if (!this.isCodeModeActive() || this.current.phase !== "idle") return false;
    const clean = planCloseSavedTabs(this.host.store.state.tabs);
    if (clean.length === 0) return false;
    const opId = ++this.nextOpId;
    this.activeOpId = opId;
    this.opNavigatedAway = false;
    const op: CloseOperationBatch = { opId, kind: "saved", pendingFiles: clean };
    void this.drainBatch(op);
    return true;
  }

  cancelClosePrompt(): void {
    if (this.current.phase !== "prompting_dirty") return;
    this.activeOpId = 0;
    this.opNavigatedAway = false;
    this.setState({ phase: "idle" });
  }

  async confirmDiscardAndClose(): Promise<void> {
    if (this.current.phase !== "prompting_dirty" || !this.isCodeModeActive()) return;
    const { op, file } = this.current;
    this.setState({ phase: "submitting_close", op, file, mode: "discard_and_close" });
    try {
      await this.host.closeTab(file, { force: true });
    } catch (error) {
      if (!this.isCodeModeActive() || this.activeOpId !== op.opId) return;
      this.setState({
        phase: "prompting_dirty",
        op,
        file,
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    if (!this.isCodeModeActive() || this.activeOpId !== op.opId) return;
    await this.drainBatch(op);
  }

  async confirmSaveAndClose(): Promise<void> {
    if (this.current.phase !== "prompting_dirty" || !this.isCodeModeActive()) return;
    const { op, file } = this.current;
    const initial = this.host.store.tabOf(file);
    if (!initial) {
      await this.drainBatch(op);
      return;
    }
    if (initial.migration.status === "pending_migration") {
      this.setState({
        phase: "prompting_dirty",
        op,
        file,
        error: `Cannot save and close ${file} while migration to ${initial.migration.toPath} is pending. Use the migration recovery banner or discard changes.`,
      });
      return;
    }
    if (initial.readOnly || initial.binary) {
      this.setState({
        phase: "prompting_dirty",
        op,
        file,
        error: `Cannot save read-only or binary file ${file}. Discard changes to close.`,
      });
      return;
    }

    this.setState({ phase: "submitting_close", op, file, mode: "save_and_close" });
    try {
      const saved = await this.host.saveFile(file);
      if (!this.isCodeModeActive() || this.activeOpId !== op.opId) return;
      const latest = this.host.store.tabOf(file);
      if (!saved || (latest && (latest.dirty || latest.conflict !== undefined))) {
        this.setState({
          phase: "prompting_dirty",
          op,
          file,
          error: latest?.conflict
            ? `Cannot save ${file}: resolve the disk conflict before closing.`
            : `Failed to save ${file}. The tab remains open so your changes are preserved.`,
        });
        return;
      }
      if (latest) {
        await this.host.closeTab(file, { force: true });
      }
    } catch (error) {
      if (!this.isCodeModeActive() || this.activeOpId !== op.opId) return;
      this.setState({
        phase: "prompting_dirty",
        op,
        file,
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    if (!this.isCodeModeActive() || this.activeOpId !== op.opId) return;
    await this.drainBatch(op);
  }

  requestRevert(file: string): boolean {
    if (!this.isCodeModeActive() || this.current.phase !== "idle") return false;
    const tab = this.host.store.tabOf(file);
    if (
      !tab ||
      !tab.dirty ||
      tab.binary ||
      tab.migration.status === "pending_migration" ||
      (tab.readOnly && tab.conflict === undefined)
    ) {
      return false;
    }
    this.setState({ phase: "prompting_revert", file, error: null });
    return true;
  }

  cancelRevertPrompt(): void {
    if (this.current.phase !== "prompting_revert") return;
    this.setState({ phase: "idle" });
  }

  async confirmRevert(): Promise<void> {
    if (this.current.phase !== "prompting_revert" || !this.isCodeModeActive()) return;
    const file = this.current.file;
    const capturedTab = this.host.store.tabOf(file);
    if (
      !capturedTab ||
      !capturedTab.dirty ||
      capturedTab.binary ||
      capturedTab.migration.status === "pending_migration"
    ) {
      this.setState({ phase: "idle" });
      return;
    }

    const token = ++this.revertToken;
    const capturedOpenEpoch = capturedTab.openEpoch;
    const capturedVersion = capturedTab.version;
    const capturedText = capturedTab.text;
    this.setState({ phase: "submitting_revert", file });

    try {
      if (capturedTab.conflict !== undefined) {
        const res = await this.host.loadDiskConflict(file);
        if (!this.isCodeModeActive() || this.revertToken !== token) return;
        const latest = this.host.store.tabOf(file);
        if (!latest || latest.openEpoch !== capturedOpenEpoch) {
          this.setState({ phase: "idle" });
          return;
        }
        if (res && res.status === "failed") {
          this.setState({
            phase: "prompting_revert",
            file,
            error: res.error ?? `Failed to revert ${file} from disk.`,
          });
          return;
        }
        if (res && res.status === "stale") {
          this.setState({
            phase: "prompting_revert",
            file,
            error:
              res.error ??
              "File changed while loading from disk; review your edits and retry revert if needed.",
          });
          return;
        }
        if (
          !res &&
          (latest.version !== capturedVersion || latest.text !== capturedText) &&
          latest.conflict !== undefined
        ) {
          this.setState({
            phase: "prompting_revert",
            file,
            error:
              "File changed while loading from disk; review your edits and retry revert if needed.",
          });
          return;
        }
        this.setState({ phase: "idle" });
        return;
      }

      let diskText = capturedTab.savedText;
      let readMeta: TabWorkflowReadResult | null = null;
      if (diskText === undefined) {
        readMeta = await this.host.readDiskFile(file);
        if (!this.isCodeModeActive() || this.revertToken !== token) return;
        diskText = readMeta.text;
      }

      const latest = this.host.store.tabOf(file);
      if (
        !latest ||
        latest.openEpoch !== capturedOpenEpoch ||
        latest.binary ||
        latest.migration.status === "pending_migration"
      ) {
        this.setState({ phase: "idle" });
        return;
      }
      if (latest.version !== capturedVersion || latest.text !== capturedText) {
        this.setState({
          phase: "prompting_revert",
          file,
          error:
            "File changed while loading from disk; review your edits and retry revert if needed.",
        });
        return;
      }

      if (readMeta !== null) {
        this.host.store.patchTab(file, {
          savedText: readMeta.text,
          baseHash: readMeta.baseHash,
          ...(readMeta.hasBom !== undefined ? { hasBom: readMeta.hasBom } : {}),
        });
      }
      this.host.applyRevertedText(file, diskText);
      this.setState({ phase: "idle" });
    } catch (error) {
      if (!this.isCodeModeActive() || this.revertToken !== token) return;
      this.setState({
        phase: "prompting_revert",
        file,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async drainBatch(op: CloseOperationBatch): Promise<void> {
    if (!this.isCodeModeActive() || this.activeOpId !== op.opId) return;
    const queue = [...op.pendingFiles];
    this.setState({ phase: "closing_clean", op: { ...op, pendingFiles: queue } });

    while (queue.length > 0) {
      if (!this.isCodeModeActive() || this.activeOpId !== op.opId) return;
      const candidate = queue.shift()!;
      const liveTab = this.host.store.tabOf(candidate);
      if (!liveTab) continue;

      if (liveTab.dirty) {
        if (op.kind === "saved") {
          continue;
        }
        this.setState({
          phase: "prompting_dirty",
          op: { ...op, pendingFiles: queue },
          file: candidate,
          error: null,
        });
        return;
      }

      const closed = await this.host.closeTab(candidate, { force: false });
      if (!this.isCodeModeActive() || this.activeOpId !== op.opId) return;
      if (!closed) {
        const postTab = this.host.store.tabOf(candidate);
        if (postTab && postTab.dirty && op.kind !== "saved") {
          this.setState({
            phase: "prompting_dirty",
            op: { ...op, pendingFiles: queue },
            file: candidate,
            error: null,
          });
          return;
        }
      }
    }

    if (!this.isCodeModeActive() || this.activeOpId !== op.opId) return;
    if (
      !this.opNavigatedAway &&
      this.host.store.state.activeDiff === null &&
      op.keepActiveFile !== undefined &&
      this.host.store.tabOf(op.keepActiveFile) !== undefined &&
      this.host.store.state.activeFile !== op.keepActiveFile
    ) {
      this.host.store.setActiveFile(op.keepActiveFile);
    }
    this.activeOpId = 0;
    this.opNavigatedAway = false;
    this.setState({ phase: "idle" });
  }
}
