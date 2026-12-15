import type { DataRoot } from "@takten/commands";
import {
  extractParamContract,
  parseMessage,
  type MessageParamContract,
} from "@takten/i18n/compiler";

import { extractConflictActual, type I18nMeta } from "../../client/contentState";
import { Store, type Observable } from "../../client/store";
import {
  buildCommitCommand,
  buildCreateKeyCommand,
  catalogCellReducer,
  classifyCatalogFile,
  decideDraftTransition,
  formatExpectedValue,
  hasActiveLocalDraft,
  readCatalogMap,
  validateCatalogDraft,
  type ActiveCell,
  type ActiveCellEvent,
  type CatalogFileRole,
  type CatalogRow,
} from "./catalogState";

export interface CreateModalDraft {
  readonly open: boolean;
  readonly key: string;
  readonly text: string;
  readonly saving: boolean;
  readonly error: string | null;
}

export interface RenameModalDraft {
  readonly target: string | null;
  readonly to: string;
  readonly saving: boolean;
  readonly error: string | null;
}

export interface CatalogDraftState {
  readonly activeCell: ActiveCell;
  readonly createModal: CreateModalDraft;
  readonly renameModal: RenameModalDraft;
}

const CLOSED_CREATE_MODAL: CreateModalDraft = {
  open: false,
  key: "",
  text: "",
  saving: false,
  error: null,
};

const CLOSED_RENAME_MODAL: RenameModalDraft = {
  target: null,
  to: "",
  saving: false,
  error: null,
};

/**
 * Narrow structural subset of `EditorService` required by `CatalogDraftSession`.
 * Keeping this structural avoids pulling UI/StyleX modules into headless unit tests.
 */
export interface CatalogDraftHost {
  readonly ui: Observable<{ readonly file: string | null }>;
  readonly contentMeta: Observable<{ readonly i18n: I18nMeta | null }>;
  readonly connection: {
    readonly state: { readonly data: ReadonlyMap<string, DataRoot> };
    run(name: string, input: unknown): Promise<unknown>;
  };
  readonly notices: {
    add(notice: { readonly title: string; readonly description?: string }): unknown;
  };
  registerLocalDraftGuard(guard: () => boolean): () => void;
  notifyLocalDraftChanged(): void;
  report(error: unknown): void;
}

/**
 * Per-`EditorService` persistent controller for i18n catalog cell drafts, conflicts,
 * in-flight submissions, and create/rename dialog drafts. Lives outside React component state
 * so global file switches (`editor.open(...)` from Explorer, Command Palette, or Find Usages)
 * never drop unsaved drafts or pending responses when `CatalogView` unmounts and remounts.
 */
export class CatalogDraftSession {
  readonly store = new Store<CatalogDraftState>({
    activeCell: { kind: "idle" },
    createModal: CLOSED_CREATE_MODAL,
    renameModal: CLOSED_RENAME_MODAL,
  });
  private nextRequestId = 1;
  private disposed = false;
  private readonly viewedByTab = new Map<string, string>();

  constructor(private readonly host: CatalogDraftHost) {}

  viewedFileFor(tabFile: string): string {
    return this.viewedByTab.get(tabFile) ?? tabFile;
  }

  setViewedFile(tabFile: string, targetFile: string): void {
    if (targetFile === tabFile) this.viewedByTab.delete(tabFile);
    else this.viewedByTab.set(tabFile, targetFile);
  }

  get activeCell(): ActiveCell {
    return this.store.state.activeCell;
  }

  get createModal(): CreateModalDraft {
    return this.store.state.createModal;
  }

  get renameModal(): RenameModalDraft {
    return this.store.state.renameModal;
  }

  hasActiveDraft(): boolean {
    const { activeCell, createModal, renameModal } = this.store.state;
    if (hasActiveLocalDraft(activeCell)) return true;
    if (
      createModal.saving ||
      (createModal.open &&
        (createModal.key.trim() !== "" || createModal.text !== "" || createModal.error !== null))
    ) {
      return true;
    }
    if (
      renameModal.saving ||
      (renameModal.target !== null &&
        ((renameModal.to.trim() !== "" && renameModal.to.trim() !== renameModal.target) ||
          renameModal.error !== null))
    ) {
      return true;
    }
    return false;
  }

  dispatch(event: ActiveCellEvent): ActiveCell {
    if (this.disposed) return this.activeCell;
    const prev = this.activeCell;
    const next = catalogCellReducer(prev, event);
    if (next !== prev) {
      this.store.set({ activeCell: next });
      this.host.notifyLocalDraftChanged();
    }
    return next;
  }

  /** Called whenever `editor.ui.state.file` changes (including global `editor.open`). */
  onFileChanged(): void {
    this.dispatch({ type: "fileChanged" });
  }

  // --- Create modal draft & conditional submit ---

  openCreateModal(): void {
    if (this.disposed || this.createModal.saving) return;
    this.store.set({
      createModal: { open: true, key: "", text: "", saving: false, error: null },
    });
    this.host.notifyLocalDraftChanged();
  }

  updateCreateDraft(patch: { readonly key?: string; readonly text?: string }): void {
    if (this.disposed || this.createModal.saving || !this.createModal.open) return;
    this.store.set({
      createModal: {
        ...this.createModal,
        ...(patch.key !== undefined && { key: patch.key }),
        ...(patch.text !== undefined && { text: patch.text }),
        error: null,
      },
    });
    this.host.notifyLocalDraftChanged();
  }

  closeCreateModal(): void {
    if (this.disposed || this.createModal.saving) return;
    if (!this.createModal.open) return;
    this.store.set({ createModal: CLOSED_CREATE_MODAL });
    this.host.notifyLocalDraftChanged();
  }

  async submitCreate(
    sourceFile: string,
    sourceLocale: string,
  ): Promise<{ readonly ok: true; readonly key: string } | { readonly ok: false }> {
    const modal = this.createModal;
    if (this.disposed || !modal.open || modal.saving) return { ok: false };

    const key = modal.key.trim();
    const sourceMap = readCatalogMap(this.host.connection.state.data.get(sourceFile));
    let validationError: string | null = null;
    if (key === "") {
      validationError = "Enter a message key";
    } else if (Object.hasOwn(sourceMap, key)) {
      validationError = `Key "${key}" already exists`;
    } else {
      validationError = validateCatalogDraft(
        modal.text,
        { kind: "source", locale: sourceLocale },
        null,
        key,
      );
    }
    if (validationError !== null) {
      this.store.set({ createModal: { ...modal, error: validationError } });
      return { ok: false };
    }

    this.store.set({ createModal: { ...modal, saving: true, error: null } });
    this.host.notifyLocalDraftChanged();

    try {
      await this.host.connection.run(
        "data.set",
        buildCreateKeyCommand(sourceFile, key, modal.text),
      );
      if (!this.disposed) {
        this.store.set({ createModal: CLOSED_CREATE_MODAL });
        this.host.notifyLocalDraftChanged();
      }
      return { ok: true, key };
    } catch (error) {
      const conflict = extractConflictActual(error);
      if (conflict) {
        const message = `Key "${key}" was created concurrently (current value: ${formatExpectedValue(conflict.actual)}). Rename the key and retry, or cancel.`;
        if (!this.disposed) {
          this.store.set({
            createModal: { ...this.createModal, open: true, saving: false, error: message },
          });
          this.host.notifyLocalDraftChanged();
          if (this.host.ui.state.file !== sourceFile) {
            this.host.notices.add({
              title: `Create message "${key}" conflict`,
              description: message,
            });
          }
        }
        return { ok: false };
      }
      const message = error instanceof Error ? error.message : String(error);
      if (!this.disposed) {
        this.store.set({
          createModal: { ...this.createModal, saving: false, error: message },
        });
        this.host.notifyLocalDraftChanged();
        this.host.report(error);
      }
      return { ok: false };
    }
  }

  // --- Rename modal draft & submit ---

  openRenameModal(target: string): void {
    if (this.disposed || this.renameModal.saving) return;
    this.store.set({
      renameModal: { target, to: target, saving: false, error: null },
    });
    this.host.notifyLocalDraftChanged();
  }

  updateRenameTo(to: string): void {
    if (this.disposed || this.renameModal.saving || this.renameModal.target === null) return;
    this.store.set({
      renameModal: { ...this.renameModal, to, error: null },
    });
    this.host.notifyLocalDraftChanged();
  }

  closeRenameModal(): void {
    if (this.disposed || this.renameModal.saving) return;
    if (this.renameModal.target === null) return;
    this.store.set({ renameModal: CLOSED_RENAME_MODAL });
    this.host.notifyLocalDraftChanged();
  }

  async submitRename(
    sourceFile: string,
    allowIncompleteCoverage = false,
  ): Promise<{ readonly ok: true; readonly to: string } | { readonly ok: false }> {
    const modal = this.renameModal;
    if (
      this.disposed ||
      this.activeCell.kind === "submitting" ||
      modal.target === null ||
      modal.saving
    ) {
      return { ok: false };
    }
    const from = modal.target;
    const to = modal.to.trim();
    const sourceMap = readCatalogMap(this.host.connection.state.data.get(sourceFile));
    let validationError: string | null = null;
    if (to === "") validationError = "New key cannot be empty";
    else if (to === from) validationError = "New key matches the current key";
    else if (Object.hasOwn(sourceMap, to)) validationError = `Key "${to}" already exists`;

    if (validationError !== null) {
      this.store.set({ renameModal: { ...modal, error: validationError } });
      return { ok: false };
    }

    this.store.set({ renameModal: { ...modal, saving: true, error: null } });
    this.host.notifyLocalDraftChanged();

    try {
      await this.host.connection.run("i18n.key.rename", {
        from,
        to,
        ...(allowIncompleteCoverage ? { allowIncompleteCoverage: true } : {}),
      });
      if (!this.disposed) {
        this.store.set({ renameModal: CLOSED_RENAME_MODAL });
        this.dispatch({ type: "keyRemoved", key: from });
        this.host.notifyLocalDraftChanged();
      }
      return { ok: true, to };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!this.disposed) {
        this.store.set({
          renameModal: { ...this.renameModal, saving: false, error: message },
        });
        this.host.notifyLocalDraftChanged();
        this.host.report(error);
      }
      return { ok: false };
    }
  }

  // --- Active cell commit & transition guard ---

  /** Commits the currently active `editing` or `conflict` cell via conditional `data.set`. */
  async commitActive(
    role: CatalogFileRole,
    sourceContract: MessageParamContract | null,
  ): Promise<boolean> {
    const current = this.activeCell;
    if (current.kind !== "editing" && current.kind !== "conflict") return false;

    const validationError = validateCatalogDraft(
      current.draftText,
      role,
      sourceContract,
      current.key,
    );
    if (validationError !== null) {
      this.dispatch({ type: "validationError", message: validationError });
      if (this.host.ui.state.file !== current.file) {
        this.host.notices.add({
          title: `Validation failed for "${current.key}"`,
          description: validationError,
        });
      }
      return false;
    }

    if (
      current.kind === "editing" &&
      ((current.baseExpected.kind === "absent" && current.draftText === "") ||
        (current.baseExpected.kind === "value" && current.baseExpected.value === current.draftText))
    ) {
      this.dispatch({ type: "cancel" });
      return true;
    }

    const requestId = this.nextRequestId++;
    const targetFile = current.file;
    const targetKey = current.key;
    const payload = buildCommitCommand(current, role);
    const next = this.dispatch({ type: "submitStart", requestId });
    if (next.kind !== "submitting" || next.requestId !== requestId) return false;

    try {
      await this.host.connection.run("data.set", payload);
      this.dispatch({ type: "submitSuccess", requestId });
      return true;
    } catch (error) {
      const conflict = extractConflictActual(error);
      if (conflict) {
        this.dispatch({
          type: "submitConflict",
          requestId,
          actual: conflict.actual,
          message: conflict.message,
        });
        if (!this.disposed && this.host.ui.state.file !== targetFile) {
          this.host.notices.add({
            title: `Write conflict for "${targetKey}"`,
            description: `Entry modified externally (current value: ${formatExpectedValue(conflict.actual)})`,
          });
        }
        return false;
      }
      const message = error instanceof Error ? error.message : String(error);
      this.dispatch({ type: "submitError", requestId, message });
      if (!this.disposed) this.host.report(error);
      return false;
    }
  }

  /**
   * Unified pre-transition guard before switching rows, clearing an entry, switching tabs,
   * or running key mutations. Resolves the active draft's role and source contract directly
   * from live `EditorService` state so even cross-file dirty drafts can settle cleanly.
   */
  async ensureDraftSettled(target?: {
    readonly file?: string;
    readonly key?: string;
  }): Promise<boolean> {
    const current = this.activeCell;
    const decision = decideDraftTransition(current, target);
    if (decision.kind === "proceed") {
      if (
        current.kind === "editing" &&
        (!target || current.file !== target.file || current.key !== target.key)
      ) {
        this.dispatch({ type: "cancel" });
      }
      return true;
    }
    if (decision.kind === "block") {
      this.host.notices.add({ title: decision.reason });
      return false;
    }

    if (current.kind !== "editing") return false;
    const i18nMeta = this.host.contentMeta.state.i18n;
    const role = classifyCatalogFile(current.file, i18nMeta);
    if (!i18nMeta || !role) {
      this.host.notices.add({
        title: `Resolve unsaved changes for "${current.key}" in "${current.file}" first`,
      });
      return false;
    }
    const sourceMap = readCatalogMap(this.host.connection.state.data.get(i18nMeta.sourceFile));
    const sourceContract = extractSourceContractForKey(sourceMap, current.key);
    return this.commitActive(role, sourceContract);
  }

  /**
   * Clears a non-source translation/overlay entry through the same 4-state conditional flow.
   * Synchronously captures `clickedValue = row.currentText` BEFORE awaiting any prior draft
   * commit so concurrent modifications to `row` during the wait surface as a real `CONFLICT`
   * instead of silently deleting the concurrent value.
   */
  async clearEntry(file: string, row: CatalogRow, role: CatalogFileRole): Promise<boolean> {
    if (role.kind === "source" || row.currentText === undefined) return false;
    return this.commitEntryValue(file, row, role, "", "Clear conflict");
  }

  /**
   * Copies source text into a non-source target entry as a single undoable conditional `data.set`.
   */
  async fillFromSource(file: string, row: CatalogRow, role: CatalogFileRole): Promise<boolean> {
    if (role.kind === "source" || row.sourceText === undefined || row.sourceText === "") {
      return false;
    }
    if (
      this.activeCell.kind === "editing" &&
      this.activeCell.file === file &&
      this.activeCell.key === row.key
    ) {
      this.dispatch({ type: "changeDraft", text: row.sourceText });
      return this.commitActive(role, row.sourceContract);
    }
    if (row.currentText === row.sourceText) return false;
    return this.commitEntryValue(file, row, role, row.sourceText, "Fill conflict");
  }

  private async commitEntryValue(
    file: string,
    row: CatalogRow,
    role: CatalogFileRole,
    nextText: string,
    conflictTitlePrefix: string,
  ): Promise<boolean> {
    const clickedValue = row.currentText;
    if (nextText !== "") {
      const validationError = validateCatalogDraft(nextText, role, row.sourceContract, row.key);
      if (validationError !== null) {
        if (!this.disposed) {
          this.host.notices.add({
            title: `Validation failed for "${row.key}"`,
            description: validationError,
          });
        }
        return false;
      }
    }
    const settled = await this.ensureDraftSettled();
    if (!settled || this.disposed || this.activeCell.kind !== "idle") return false;

    const requestId = this.nextRequestId++;
    this.dispatch({
      type: "beginEdit",
      file,
      key: row.key,
      currentValue: clickedValue,
    });
    this.dispatch({ type: "changeDraft", text: nextText });
    const submitting = this.dispatch({ type: "submitStart", requestId });
    if (submitting.kind !== "submitting" || submitting.requestId !== requestId) return false;

    const payload = buildCommitCommand(submitting, role);
    try {
      await this.host.connection.run("data.set", payload);
      this.dispatch({ type: "submitSuccess", requestId });
      return true;
    } catch (error) {
      const conflict = extractConflictActual(error);
      if (conflict) {
        this.dispatch({
          type: "submitConflict",
          requestId,
          actual: conflict.actual,
          message: conflict.message,
        });
        if (!this.disposed && this.host.ui.state.file !== file) {
          this.host.notices.add({
            title: `${conflictTitlePrefix} for "${row.key}"`,
            description: `Entry modified externally (current value: ${formatExpectedValue(conflict.actual)})`,
          });
        }
        return false;
      }
      const message = error instanceof Error ? error.message : String(error);
      this.dispatch({ type: "submitError", requestId, message });
      if (!this.disposed) this.host.report(error);
      return false;
    }
  }

  dispose(): void {
    this.disposed = true;
  }
}

function extractSourceContractForKey(
  sourceMap: Readonly<Record<string, string>>,
  key: string,
): MessageParamContract | null {
  const sourceText = Object.hasOwn(sourceMap, key) ? sourceMap[key] : undefined;
  if (sourceText === undefined || sourceText === "") return null;
  try {
    return extractParamContract(parseMessage(sourceText));
  } catch {
    return null;
  }
}

const sessions = new WeakMap<object, CatalogDraftSession>();

/** Returns (or lazily initializes) the persistent `CatalogDraftSession` bound to `host`. */
export function getCatalogDraftSession(host: CatalogDraftHost): CatalogDraftSession {
  let session = sessions.get(host);
  if (!session) {
    session = new CatalogDraftSession(host);
    sessions.set(host, session);
  }
  return session;
}

/** Disposes and detaches the `CatalogDraftSession` bound to `host`. */
export function disposeCatalogDraftSession(host: CatalogDraftHost): void {
  const session = sessions.get(host);
  if (!session) return;
  session.dispose();
  sessions.delete(host);
}

/**
 * Attaches the plugin-lifetime i18n draft session to `host`:
 * - registers the global `registerLocalDraftGuard` so reloads are deferred even when `CatalogView` is unmounted;
 * - subscribes to `host.ui` file changes so global `editor.open(...)` preserves dirty/conflict/submitting/modal state.
 */
export function attachCatalogDraftSession(host: CatalogDraftHost): () => void {
  const session = getCatalogDraftSession(host);
  const stopGuard = host.registerLocalDraftGuard(() => session.hasActiveDraft());
  let lastFile = host.ui.state.file;
  const stopUi = host.ui.subscribe(() => {
    const nextFile = host.ui.state.file;
    if (nextFile !== lastFile) {
      lastFile = nextFile;
      session.onFileChanged();
    }
  });
  return () => {
    stopUi();
    stopGuard();
    disposeCatalogDraftSession(host);
  };
}
