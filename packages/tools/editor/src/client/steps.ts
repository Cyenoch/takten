import type { HistoryItem } from "@takten/session/client";

import { changedEntities, describeStep } from "./changes";
import type { EditorService } from "./editor";
import { t } from "./messages";
import { UserError } from "./userError";

/** What a step did, in one line. */
export function stepText(editor: EditorService, item: HistoryItem): string {
  const nameOf = (file: string, entity: string) => editor.nameOf(file, entity);
  return describeStep(editor.registry, nameOf, editor.extensions.state.dataFiles, item);
}

/** The entities of a step that can be shown now. */
export function shownEntities(editor: EditorService, item: HistoryItem): readonly string[] {
  const { file, entities } = changedEntities(item);
  const open = editor.document;
  if (open.kind !== "ok" || open.file !== file) return [];
  const { resolved } = open;
  return entities.flatMap((id) => {
    const entity = resolved.entities.has(id) ? id : resolved.instances.get(id);
    return entity === undefined ? [] : [entity];
  });
}

/** Nothing that is gone stays selected; when nothing is left, what the step changed is selected instead. */
function reselect(editor: EditorService, step: HistoryItem): void {
  const open = editor.document;
  if (open.kind !== "ok") return;
  const { selection } = editor.ui.state;
  const kept = selection.filter((id) => open.resolved.entities.has(id));
  if (kept.length > 0) {
    if (kept.length < selection.length) editor.select(kept);
    return;
  }
  editor.select(shownEntities(editor, step));
}

/** One of this person's own steps, as it is after that; null if there was none. */
async function moveOnce(
  { connection }: EditorService,
  type: "undo" | "redo",
): Promise<HistoryItem | null> {
  const wasApplied = new Map(connection.state.history.map(({ id, applied }) => [id, applied]));
  await connection.request({ type });
  // What was still on its way then has been applied before this.
  const moved = connection.state.history.filter(
    ({ id, applied }) => (wasApplied.get(id) ?? true) === !applied,
  );
  // Others can have been asked for together with it.
  return moved.at(type === "undo" ? 0 : -1) ?? null;
}

/** It can be out of sight, or from before the page was loaded. */
function tell(editor: EditorService, title: string, step: HistoryItem): void {
  const { file } = changedEntities(step);
  const isHere = file === null || file === editor.ui.state.file;
  editor.notices.add({
    id: "travel",
    type: "done",
    title,
    description: (isHere ? "" : `${file}: `) + stepText(editor, step),
    timeout: 4000,
  });
}

/** Says what was taken back. */
export async function travel(editor: EditorService, type: "undo" | "redo"): Promise<void> {
  const { unsaved } = editor.connection.state.status;
  const step = await moveOnce(editor, type);
  if (!step) return;
  reselect(editor, step);
  // Only then is the disk ahead of the editor; moves of files are undone on the disk too.
  const isBehind = unsaved.length === 0 && editor.connection.state.status.unsaved.length > 0;
  tell(editor, type === "redo" ? t.history.redone : t.history.undoneNow(isBehind), step);
}

/**
 * Undoes or redoes this person's own steps until `goal` is the last of them. What others did stays, and their steps
 * are nothing to go to.
 */
export async function travelTo(editor: EditorService, goal: HistoryItem): Promise<void> {
  const { connection, running } = editor;
  if (goal.source !== connection.state.source || running.state.resolved !== null) return;
  const type = goal.applied ? "undo" : "redo";
  const isThere = () => {
    const own = connection.state.history.filter(({ source }) => source === goal.source);
    return goal.applied
      ? !own.some(({ id, applied }) => applied && id > goal.id)
      : own.some(({ id, applied }) => applied && id === goal.id);
  };
  let count = 0;
  let last: HistoryItem | null = null;
  while (!isThere()) {
    const { canUndo, canRedo } = connection.state.status;
    const step = (type === "undo" ? canUndo : canRedo) ? await moveOnce(editor, type) : null;
    const isPast = step !== null && (type === "undo" ? step.id <= goal.id : step.id > goal.id);
    // New steps have taken its place, or a later one was given up.
    if (isPast) await moveOnce(editor, type === "undo" ? "redo" : "undo");
    if (!step || isPast) throw new UserError(t.history.unreachable);
    last = step;
    count++;
  }
  if (last === null) return;
  reselect(editor, last);
  tell(editor, t.history.travelled[type](count), goal);
}
