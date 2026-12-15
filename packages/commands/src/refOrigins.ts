import { assetKeyOf, invertRefEdits, pathAfterEdits, type RefEdit } from "./assetKeys";
import { fileSlots } from "./assetUses";
import { getData, type DataKind, type DataRoot, type DataValue } from "./data";
import { invertMoves, type FileMove } from "./moves";
import { isWithin, type DocumentOp } from "./ops";
import type { HistoryEntry } from "./session";

type EditsByFile = ReadonlyMap<string, readonly RefEdit[]>;
type Side = "editorRefEdits" | "diskRefEdits";

/** Where a reference is: the path of the value, or of the key that is the name. */
interface Place {
  readonly file: string;
  readonly path: readonly string[];
}

const placeOf = (edit: RefEdit, assetsDir: string): readonly string[] =>
  edit.kind === "value" ? edit.path : [...edit.objectPath, assetKeyOf(edit.from, assetsDir)];

const fileAfter = (file: string, moves: readonly FileMove[]): string =>
  moves.find(({ from }) => from === file)?.to ?? file;

/** What `file` has been called, or is called again after a redo. */
function namesOf(history: readonly HistoryEntry[], file: string): ReadonlySet<string> {
  const names = new Set([file]);
  for (const entry of [...[...history].reverse(), ...history]) {
    for (const { from, to } of entry.moves) {
      if (names.has(to)) names.add(from);
      if (!entry.applied && names.has(from)) names.add(to);
    }
  }
  return names;
}

/** Whether `op` has put another reference at `path`, where one like that of `edit` is. What is beside it in there does not count. */
function changesReference(
  op: DocumentOp,
  path: readonly string[],
  edit: RefEdit,
  assetsDir: string,
): boolean {
  if (!isWithin(op.path, path)) return false;
  const named = (side: DataValue | undefined) => {
    const value = getData(side as DataRoot | undefined, path.slice(op.path.length));
    if (edit.kind === "key") return value !== undefined;
    if (typeof value !== "string") return undefined;
    return fileSlots({ kind: edit.refKind, written: value }, assetsDir).find(
      ({ slot }) => slot === edit.slot,
    )?.file;
  };
  return named(op.before) !== named(op.after);
}

/**
 * Where a reference of a step is now: one that it has changed, or that it changes again if it is undone now. `edit` starts
 * from how it is written now. None if a later step has put another one there. More than one if an undone step before it has
 * another name for the key, because that may be undone for longer.
 */
function placesNow(
  history: readonly HistoryEntry[],
  entry: HistoryEntry,
  file: string,
  edit: RefEdit,
  side: Side,
  assetsDir: string,
): readonly Place[] {
  const path = placeOf(edit, assetsDir);
  let places: readonly Place[] = [
    { file: entry.applied ? file : fileAfter(file, invertMoves(entry.moves)), path },
  ];
  if (!entry.applied) {
    for (const older of [...history].reverse()) {
      if (older.applied || older.id >= entry.id) continue;
      const before = places.map((place) => ({
        file: fileAfter(place.file, invertMoves(older.moves)),
        path: pathAfterEdits(
          place.path,
          invertRefEdits(older[side]?.get(place.file) ?? [], assetsDir),
          assetsDir,
        ),
      }));
      const known = new Set(places.map((place) => JSON.stringify(place)));
      places = [...places, ...before.filter((place) => !known.has(JSON.stringify(place)))];
    }
  }
  for (const later of history) {
    if (!later.applied || later.id <= entry.id) continue;
    places = places.flatMap((place) => {
      const name = fileAfter(place.file, later.moves);
      const edits = later[side]?.get(name);
      if (edits) return [{ file: name, path: pathAfterEdits(place.path, edits, assetsDir) }];
      const isGone =
        side === "editorRefEdits" &&
        later.ops.some(
          (op) => op.file === name && changesReference(op, place.path, edit, assetsDir),
        );
      return isGone ? [] : [{ file: name, path: place.path }];
    });
  }
  return places;
}

/**
 * The reference edits on disk of every step that `written`, with which a save replaces `file`, changes: what was there before
 * is not on disk any more, and what is there now comes from the steps that made it in the editor. References that the save
 * finds on disk as they are stay what they were, whoever wrote them. By step, only what is another list now, which can be empty.
 */
export function diskEditsAfterSave(
  history: readonly HistoryEntry[],
  file: string,
  written: readonly DocumentOp[],
  assetsDir: string,
): ReadonlyMap<number, EditsByFile> {
  const changed = new Map<number, Map<string, readonly RefEdit[]>>();
  if (written.length === 0) return changed;
  const names = namesOf(history, file);
  for (const entry of history) {
    for (const name of names) {
      if (!entry.editorRefEdits?.has(name) && !entry.diskRefEdits?.has(name)) continue;
      const turned = (edits: readonly RefEdit[]) =>
        entry.applied ? invertRefEdits(edits, assetsDir) : edits;
      const isWritten = (edit: RefEdit, side: Side) =>
        placesNow(history, entry, name, edit, side, assetsDir).some(
          (place) =>
            place.file === file &&
            written.some((op) => changesReference(op, place.path, edit, assetsDir)),
        );
      const known = turned(entry.diskRefEdits?.get(name) ?? []);
      const kept = known.filter((edit) => !isWritten(edit, "diskRefEdits"));
      const made = turned(entry.editorRefEdits?.get(name) ?? []).filter((edit) =>
        isWritten(edit, "editorRefEdits"),
      );
      if (made.length === 0 && kept.length === known.length) continue;
      const next = changed.get(entry.id) ?? new Map<string, readonly RefEdit[]>();
      changed.set(entry.id, next.set(name, turned([...kept, ...made])));
    }
  }
  return changed;
}

/**
 * What a step changes in the editor that it does not change on disk too. With a key that gets its new name in both, nothing
 * has become different between them.
 */
export function authoredOps(
  ops: readonly DocumentOp[],
  editor: EditsByFile,
  disk: EditsByFile,
  kindOf: (file: string) => DataKind | undefined,
  assetsDir: string,
): readonly DocumentOp[] {
  return [...new Set(ops.map(({ file }) => file))].flatMap((file) => {
    const own = ops.filter((op) => op.file === file);
    if (!kindOf(file)) return own;
    const isSame = (a: RefEdit, b: RefEdit) =>
      a.kind === "key" &&
      b.kind === "key" &&
      a.from === b.from &&
      a.to === b.to &&
      a.objectPath.length === b.objectPath.length &&
      isWithin(a.objectPath, b.objectPath);
    const edits = editor.get(file) ?? [];
    const onDisk = disk.get(file) ?? [];
    const shared = edits.filter((edit) => onDisk.some((other) => isSame(edit, other)));
    if (shared.length === 0) return own;
    const places = [...shared, ...invertRefEdits(shared, assetsDir)].map((edit) =>
      placeOf(edit, assetsDir),
    );
    const isShared = (path: readonly string[]) =>
      places.some((place) => place.length === path.length && isWithin(place, path));
    return [
      ...own.filter((op) => !isShared(op.path)),
      ...edits
        .filter((edit) => !shared.includes(edit))
        .map((edit): DocumentOp => ({
          file,
          path:
            edit.kind === "value"
              ? pathAfterEdits(edit.path, shared, assetsDir)
              : [...edit.objectPath, assetKeyOf(edit.to, assetsDir)],
        })),
    ];
  });
}
