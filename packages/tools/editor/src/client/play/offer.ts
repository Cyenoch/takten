import { fieldWriteError } from "@takten/scene";

import type { EditorService } from "../editor";
import { t } from "../messages";
import { Store } from "../store";
import { UserError } from "../userError";
import { stageClearEdits, type PlayEdit, type PlayEdits } from "./edits";
import { isWanted, keepCommands, keepGroups, type KeepGroup, type KeepRow } from "./keep";
import { changedFields } from "./live";

/** A run that waits for the answer. */
export interface Leaving {
  readonly to: "stop" | "restart" | "inspect" | "return-original" | "take-over" | "import";
  /** What going back to it does. */
  readonly back: "running" | "paused";
}

export interface Offer {
  /** What the game has changed in the selection; null for what the person has set. */
  readonly changes: readonly PlayEdit[] | null;
  /** Null after a reload: there is no run to go back to, and what was set would be out of sight. */
  readonly leaving: Leaving | null;
  /** After the person has decided. */
  decided(): void;
  /** The person wants neither. */
  back(): void;
}

export const canGoBack = ({ changes, leaving }: Offer) => changes !== null || leaving !== null;

interface WriteState {
  /** Null while the dialog is closed. */
  readonly offer: Offer | null;
  /** Rows whose tick was changed. */
  readonly ticks: Readonly<Record<string, boolean>>;
  /** The prefabs of the groups that go into theirs. */
  readonly prefabs: Readonly<Record<string, string>>;
  readonly writing: boolean;
}

const closed: WriteState = { offer: null, ticks: {}, prefabs: {}, writing: false };

/** Values of the running game that the user is asked about before they go into the documents. */
export class WriteBack extends Store<WriteState> {
  constructor(
    private readonly editor: EditorService,
    private readonly edits: PlayEdits,
    private readonly readOnlyReason?: () => string | null,
    private readonly runRevision?: () => string | undefined,
  ) {
    super(closed);
  }

  /** What the game has changed since its start in the selected entities. */
  offerSelection(): void {
    const { editor } = this;
    const lock = this.readOnlyReason?.();
    if (lock) {
      editor.report(new UserError(lock));
      return;
    }
    if (this.state.offer) return;
    const open = editor.document;
    const { before } = editor.running.state;
    if (open.kind !== "ok" || !open.live || !before) return;
    const { file, resolved } = open;
    const changes = editor.ui.state.selection.flatMap((entity) => {
      const [live, start] = [resolved.entities.get(entity), before.entities.get(entity)];
      if (!live || !start) return [];
      return Object.keys(start.components).flatMap((component): PlayEdit[] => {
        if (!(component in live.components)) return [];
        const type = editor.registry.get(component);
        if (!type) return [];
        return Object.entries(changedFields(editor.registry, component, live, start))
          .filter(
            ([field]) =>
              fieldWriteError(type, field, "promotion") === null &&
              !this.edits.state.list.some(
                (edit) =>
                  edit.file === file &&
                  edit.entity === entity &&
                  edit.component === component &&
                  edit.field === field &&
                  !edit.rewound &&
                  edit.scope?.kind === "step-override",
              ),
          )
          .map(([field, value]) => ({
            file,
            entity,
            component,
            field,
            value,
            gesture: "",
            step: 0,
            rewound: false,
          }));
      });
    });
    const nothing = () => {};
    if (this.groups(changes).length === 0) editor.report(new UserError(t.play.nothingToWrite));
    else this.present({ changes, leaving: null, decided: nothing, back: nothing });
  }

  private present(offer: Offer): void {
    try {
      this.set({ ...closed, offer });
    } catch (error) {
      if (this.state.offer === offer) this.cancel(offer);
      throw error;
    }
  }

  /**
   * Goes on with `decided` once the person has decided about what was set, which is at once if nothing was. While there is
   * another question, that one stays.
   */
  ask(leaving: Leaving | null, decided: () => void, back: () => void): void {
    if (this.state.offer) {
      back();
      return;
    }
    // Only edits recovered after a reload have no running session to retire them.
    const confirm = () => {
      if (!leaving) stageClearEdits(this.edits)?.((error) => this.editor.report(error));
      decided();
    };
    const groups = this.groups(null);
    // A saved edit still belongs to the attempt, even when its value matches the project.
    if (groups.length > 0 || (leaving?.to === "inspect" && this.edits.state.list.length > 0)) {
      this.present({ changes: null, leaving, decided: confirm, back });
      return;
    }
    if (leaving?.to === "inspect") return back();
    confirm();
  }

  /** The page was loaded again while the game ran: asks as soon as the documents are there. Returns how to stop it. */
  afterReload(): () => void {
    const { connection } = this.editor;
    const look = () => {
      if (connection.state.connection !== "open") return;
      stop();
      const nothing = () => {};
      if (this.edits.state.list.length > 0 || (this.edits.state.ops?.length ?? 0) > 0) {
        this.ask(null, nothing, nothing);
      }
    };
    const stop = connection.subscribe(look);
    look();
    return stop;
  }

  /** What the person has set comes first. */
  groups(changes: readonly PlayEdit[] | null): readonly KeepGroup[] {
    const { list, ops } = this.edits.state;
    const { prefabs } = this.state;
    if (!changes) return keepGroups(this.editor, list, prefabs, ops ?? []);
    const set = new Set(list.map(({ entity, component }) => `${entity} ${component}`));
    const isSet = ({ rows }: KeepGroup) =>
      rows.some(({ edits }) => edits.some((e) => set.has(`${e.entity} ${e.component}`)));
    return keepGroups(this.editor, changes, prefabs).toSorted(
      (a, b) => Number(isSet(b)) - Number(isSet(a)),
    );
  }

  isTicked({ lost }: KeepGroup, row: KeepRow): boolean {
    const { offer, ticks } = this.state;
    const onlyStepOverrides =
      offer?.changes === null &&
      row.edits.length > 0 &&
      row.edits.every((edit) => edit.scope?.kind === "step-override");
    const atFirst = offer?.changes
      ? isWanted(row, this.edits.state.list)
      : !row.rewound && !onlyStepOverrides;
    return !onlyStepOverrides && lost === null && row.lost === null && (ticks[row.key] ?? atFirst);
  }

  /** The groups with only what is ticked. */
  chosen(groups: readonly KeepGroup[]): readonly KeepGroup[] {
    return groups.map((group) => ({
      ...group,
      rows: group.rows.filter((row) => this.isTicked(group, row)),
    }));
  }

  /** One undo step for all that is ticked. What was set stays until it is written. */
  async write(): Promise<void> {
    const { offer, writing } = this.state;
    if (!offer || writing) return;
    const pending = this.edits.state;
    let done = false;
    try {
      const rows = this.chosen(this.groups(offer.changes)).flatMap((group) => group.rows);
      if (rows.length === 0) return;
      const revision = this.runRevision?.();
      this.set({ writing: true });
      // A listener can close the run or undo a field before the request is sent.
      if (this.state.offer !== offer || this.edits.state !== pending) return;
      const lock = this.readOnlyReason?.();
      if (lock) throw new UserError(lock);
      done = await this.editor.sendAll("play.writeBack", keepCommands(this.editor, rows), revision);
    } catch (error) {
      this.editor.report(error);
    } finally {
      if (this.state.offer === offer) this.set({ writing: false });
    }
    if (this.state.offer !== offer || this.edits.state !== pending) return;
    // Saving changes the project's revision. The prepared import belongs to the old one.
    if (offer.leaving?.to === "import" || (done && offer.leaving?.to === "inspect")) this.back();
    else if (done) this.finish();
  }

  finish(): void {
    const { offer, writing } = this.state;
    if (!offer || writing) return;
    const pending = this.edits.state;
    try {
      this.set(closed);
    } catch (error) {
      // A failed dismissal must release a waiting import without accepting the replacement.
      offer.back();
      throw error;
    }
    if (this.state.offer || this.edits.state !== pending) return offer.back();
    offer.decided();
  }

  back(): void {
    const { offer, writing } = this.state;
    if (!offer || writing || !canGoBack(offer)) return;
    this.cancel(offer);
  }

  /** Invalidate the closing run's dialog before its first cleanup callback. */
  dismissRun() {
    const { offer } = this.state;
    if (offer && canGoBack(offer)) return this.stage(closed);
    return undefined;
  }

  /** A stopped or superseded import must also release a candidate waiting for a write. */
  cancelImport(): void {
    const { offer } = this.state;
    if (offer?.leaving?.to !== "import") return;
    this.cancel(offer);
  }

  private cancel(offer: Offer): void {
    try {
      this.set(closed);
    } finally {
      offer.back();
    }
  }
}
