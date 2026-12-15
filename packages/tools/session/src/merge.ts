import {
  dataEqual,
  diffData,
  diffDocument,
  entityDepth,
  getData,
  isDataObject,
  isWithin,
  orderedRowIds,
  setAt,
  setData,
  type DataObject,
  type DataRoot,
  type DataValue,
  type DocumentOp,
} from "@takten/commands";
import { compareKeys, own, type JsonValue, type SourceDocument } from "@takten/scene";

export type Content = SourceDocument | DataRoot;
/** Keys from the top of a file. */
export type Path = readonly string[];
/** Merge strategy: `"scene"` for scenes/prefabs, `"data"` for generic data files, `"row-ordered"` for CSV tables. */
export type MergeMode = "scene" | "data" | "row-ordered";

const isDataMode = (mode: boolean | MergeMode): boolean =>
  mode === true || mode === "data" || mode === "row-ordered";
const isRowOrderedMode = (mode: boolean | MergeMode): boolean => mode === "row-ordered";

export interface TableOrderMergeResult {
  /** True only when surviving order, all insertions, and concurrent same-PK insertions merged cleanly without conflict. */
  readonly ok: boolean;
  /** Merged row ID sequence (when `orderConflict` is false and `positionConflicts` is empty). */
  readonly order: readonly string[];
  /** Surviving rows were reordered differently on both sides, or an inserted row's anchor boundary was deleted/reordered. */
  readonly orderConflict: boolean;
  /** Row IDs concurrently added by both sides (`base[id] === undefined`) with differing column values. */
  readonly atomicRowConflicts: readonly string[];
  /** Row IDs concurrently added by both sides (`base[id] === undefined`) at differing effective anchor gaps. */
  readonly positionConflicts: readonly string[];
}

const ANCHOR_START = "\0start";
const ANCHOR_END = "\0end";

function sameStringOrder(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

function stripRowOrderFromRow(row: DataValue | undefined): DataValue | undefined {
  if (!isDataObject(row)) return row;
  if (!Object.hasOwn(row, "$row")) return row;
  const { $row: _ignored, ...rest } = row;
  return rest;
}

function stripRowOrder(table: DataObject): DataObject {
  const out: Record<string, DataValue> = {};
  for (const [id, row] of Object.entries(table)) {
    out[id] = stripRowOrderFromRow(row) as DataValue;
  }
  return out;
}

/**
 * Anchor-based drift-free 3-way row-order merge for `rowOrdered` tables:
 * 1. Compares relative order of surviving baseline rows (ignoring mechanical `$row` shifts from insertions/deletions).
 * 2. Places each single-side inserted row using its immediate baseline anchor pair `(prevBaseId | START, nextBaseId | END)`.
 * 3. Flags concurrent same-PK additions (`base[id] === undefined`) with differing column values (`atomicRowConflicts`)
 *    or differing effective anchor gaps (`positionConflicts`).
 */
export function mergeTableOrder(
  base: DataObject,
  ours: DataObject,
  theirs: DataObject,
): TableOrderMergeResult {
  const baseOrder = orderedRowIds(base);
  const oursOrder = orderedRowIds(ours);
  const theirsOrder = orderedRowIds(theirs);

  const baseSet = new Set(baseOrder);
  const oursSet = new Set(oursOrder);
  const theirsSet = new Set(theirsOrder);
  const survivingSet = new Set(baseOrder.filter((id) => oursSet.has(id) && theirsSet.has(id)));

  const baseSurv = baseOrder.filter((id) => survivingSet.has(id));
  const oursSurv = oursOrder.filter((id) => survivingSet.has(id));
  const theirsSurv = theirsOrder.filter((id) => survivingSet.has(id));

  const oursMoved = !sameStringOrder(baseSurv, oursSurv);
  const theirsMoved = !sameStringOrder(baseSurv, theirsSurv);
  let orderConflict = oursMoved && theirsMoved && !sameStringOrder(oursSurv, theirsSurv);
  const mergedSurv = theirsMoved && !oursMoved ? theirsSurv : oursSurv;

  const anchorOf = (
    order: readonly string[],
    idx: number,
  ): {
    readonly prev: string;
    readonly next: string;
    readonly valid: boolean;
    readonly gap: number;
  } => {
    let prev = ANCHOR_START;
    for (let i = idx - 1; i >= 0; i--) {
      if (baseSet.has(order[i]!)) {
        prev = order[i]!;
        break;
      }
    }
    let next = ANCHOR_END;
    for (let i = idx + 1; i < order.length; i++) {
      if (baseSet.has(order[i]!)) {
        next = order[i]!;
        break;
      }
    }
    if (prev !== ANCHOR_START && !survivingSet.has(prev)) {
      return { prev, next, valid: false, gap: -1 };
    }
    if (next !== ANCHOR_END && !survivingSet.has(next)) {
      return { prev, next, valid: false, gap: -1 };
    }
    const prevPos = prev === ANCHOR_START ? -1 : mergedSurv.indexOf(prev);
    const nextPos = next === ANCHOR_END ? mergedSurv.length : mergedSurv.indexOf(next);
    const valid = !orderConflict && nextPos === prevPos + 1;
    return { prev, next, valid, gap: prevPos + 1 };
  };

  const gapOurs = new Map<number, string[]>();
  const gapTheirs = new Map<number, string[]>();
  const gapBoth = new Map<number, string[]>();
  const pushGap = (map: Map<number, string[]>, gap: number, id: string) => {
    const list = map.get(gap);
    if (list) list.push(id);
    else map.set(gap, [id]);
  };

  const atomicRowConflicts: string[] = [];
  const positionConflicts: string[] = [];

  for (let i = 0; i < oursOrder.length; i++) {
    const id = oursOrder[i]!;
    if (baseSet.has(id)) continue;
    const anchorOurs = anchorOf(oursOrder, i);
    if (theirsSet.has(id)) {
      const theirsIdx = theirsOrder.indexOf(id);
      const anchorTheirs = anchorOf(theirsOrder, theirsIdx);
      const colsEqual = dataEqual(
        stripRowOrderFromRow(own(ours, id)),
        stripRowOrderFromRow(own(theirs, id)),
      );
      const anchorsEqual =
        anchorOurs.valid &&
        anchorTheirs.valid &&
        anchorOurs.prev === anchorTheirs.prev &&
        anchorOurs.next === anchorTheirs.next;
      if (!colsEqual) atomicRowConflicts.push(id);
      if (!anchorsEqual) positionConflicts.push(id);
      if (anchorOurs.valid) pushGap(gapBoth, anchorOurs.gap, id);
    } else if (!anchorOurs.valid) {
      orderConflict = true;
    } else {
      pushGap(gapOurs, anchorOurs.gap, id);
    }
  }

  for (let i = 0; i < theirsOrder.length; i++) {
    const id = theirsOrder[i]!;
    if (baseSet.has(id) || oursSet.has(id)) continue;
    const anchorTheirs = anchorOf(theirsOrder, i);
    if (!anchorTheirs.valid) {
      orderConflict = true;
    } else {
      pushGap(gapTheirs, anchorTheirs.gap, id);
    }
  }

  const order: string[] = [];
  if (!orderConflict && positionConflicts.length === 0) {
    for (let gap = 0; gap <= mergedSurv.length; gap++) {
      const o = gapOurs.get(gap) ?? [];
      const t = gapTheirs.get(gap) ?? [];
      const b = gapBoth.get(gap) ?? [];
      const sides = (o.length > 0 ? 1 : 0) + (t.length > 0 ? 1 : 0) + (b.length > 0 ? 1 : 0);
      if (sides === 1) {
        order.push(...o, ...t, ...b);
      } else if (sides > 1) {
        order.push(...[...o, ...t, ...b].sort(compareKeys));
      }
      if (gap < mergedSurv.length) order.push(mergedSurv[gap]!);
    }
  }

  return {
    ok: !orderConflict && atomicRowConflicts.length === 0 && positionConflicts.length === 0,
    order,
    orderConflict,
    atomicRowConflicts,
    positionConflicts,
  };
}

/**
 * The three versions of a file that belong together. `base` is the one on disk that the editor has dealt with, place by
 * place: it has taken it over, or the person has decided about it.
 */
export interface Versions {
  readonly base: Content;
  readonly editor: Content;
  readonly disk: Content;
}

/** How the content of a kind of file is compared and changed. */
interface Format<T> {
  diff(file: string, before: T | undefined, after: T | undefined): readonly DocumentOp[];
  /** Null if what should hold the value is not there. */
  put(
    content: T | undefined,
    path: Path,
    value: DataValue | undefined,
  ): { readonly content: T | undefined } | null;
  /** What people see as one value. */
  placeOf(path: Path): Path;
  /** What the place is about. Two places with the same subject, or one in the other, cannot be decided on their own. */
  subjectOf(place: Path): Path;
  /** What holds the path and is another kind of thing in one of the versions, so that single values in it say nothing. */
  replacedAt(path: Path, versions: readonly T[]): Path | undefined;
}

const LAYER = ["removed", "overrides", "added"];

const SCENE: Format<SourceDocument> = {
  diff: diffDocument,
  put(content, path, value) {
    const done = setAt(content, path, value as JsonValue | undefined);
    return done && { content: done.document };
  },
  // The field: items of a list have no meaning on their own.
  placeOf: (path) => path.slice(0, entityDepth(path) + 2),
  // What an instance says about one entity of its prefab is in three places. Below an instance in that, it says so either
  // there (`added.arm.overrides.hand`) or with a longer id (`overrides["arm/hand"]`).
  subjectOf(place) {
    const depth = entityDepth(place);
    return place.flatMap((key, i) => {
      if (i >= depth || !LAYER.includes(place[i - (i % 2)] as string)) return [key];
      return i % 2 === 0 ? ["*"] : key.split("/").flatMap((id, at) => (at > 0 ? ["*", id] : [id]));
    });
  },
  // An entity that became an instance, or the other way round, or is one of another prefab.
  replacedAt(path, versions) {
    for (let depth = 0; depth <= entityDepth(path); depth += 2) {
      const holder = path.slice(0, depth);
      const link = [...holder, depth === 0 ? "base" : "prefab"];
      if (new Set(versions.map((content) => getData(content, link))).size > 1) return holder;
    }
    return undefined;
  },
};

const DATA: Format<DataRoot> = {
  diff: diffData,
  put(content, path, value) {
    const done = setData(content, path, value);
    return done && { content: done.data };
  },
  placeOf: (path) => path,
  subjectOf: (place) => place,
  replacedAt: () => undefined,
};

const formatOf = (mode: boolean | MergeMode) =>
  (isDataMode(mode) ? DATA : SCENE) as Format<Content>;

/**
 * What these versions of an instance have about the same as a place in `removed`, itself included; null for any other place.
 * All of that belongs to whatever somebody decides about it.
 */
function removalOf(
  mode: boolean | MergeMode,
  place: Path,
  versions: readonly (Content | undefined)[],
): readonly Path[] | null {
  const at = entityDepth(place) - 2;
  if (isDataMode(mode) || at < 0 || place[at] !== "removed") return null;
  const id = place[at + 1] as string;
  // What is below an instance belongs to all of it, not to one of its components.
  const isWhole = place.length === at + 2;
  const isAbout = (key: string) => key === id || (isWhole && key.startsWith(`${id}/`));
  return LAYER.flatMap((layer) => {
    const entities = versions.map((version) => getData(version, [...place.slice(0, at), layer]));
    const keys = entities.flatMap((each) => (isDataObject(each) ? Object.keys(each) : []));
    const ids = new Set([id, ...keys.filter(isAbout)]);
    return [...ids].map((key) => place.with(at, layer).with(at + 1, key));
  });
}

/**
 * What one side has at a place. For something of a prefab that a side can remove it is `true` if it did, otherwise what it
 * changes about it.
 */
export function valueAt(
  mode: boolean | MergeMode,
  content: Content | undefined,
  place: Path,
): DataValue | undefined {
  const value = getData(content, place);
  const about = removalOf(mode, place, [content]);
  if (!about || value === true) return value;
  const at = entityDepth(place) - 2;
  const { length } = place[at + 1] as string;
  // Also what it removes from an entity that it keeps.
  return Object.fromEntries(
    about.flatMap((path) => {
      const change = getData(content, path);
      return change === undefined ? [] : [[`${path[at]}${path[at + 1]?.slice(length)}`, change]];
    }),
  );
}

/** One of them contains, or is, the other. */
const overlap = (a: Path, b: Path) => isWithin(a, b) || isWithin(b, a);

/**
 * The places, with the one in `removed` for what is in more than one section of an instance, or there with ids of other
 * lengths: only that has all of it. So it is if one side has added something with the id of a part that the prefab has too by
 * now.
 */
function asOne({ subjectOf }: Format<Content>, places: readonly Path[]): Path[] {
  const all = places.map((place) => ({ place, subject: subjectOf(place) }));
  return all.map(({ place, subject }) => {
    const splits = all.flatMap((other) => {
      const at = place.findIndex((key, i) => other.place[i] !== key);
      if (overlap(place, other.place) || !overlap(subject, other.subject)) return [];
      return [{ at: at - (at % 2), id: other.place[at - (at % 2) + 1] as string }];
    });
    // The outermost one has the others.
    const [split] = splits.sort((a, b) => a.at - b.at || a.id.length - b.id.length);
    if (!split) return place;
    const { at, id } = split;
    const own = place[at + 1] as string;
    if (id === own) return place.slice(0, at + 3).with(at, "removed");
    return [...place.slice(0, at), "removed", id.length < own.length ? id : own];
  });
}

/** Without places whose subject is in that of another one, or there twice. */
function outermost(format: Format<Content>, places: readonly Path[]): Path[] {
  const { subjectOf } = format;
  const all = asOne(format, places).map((place) => ({ place, subject: subjectOf(place) }));
  return all
    .filter(({ subject }, i) =>
      all.every(
        (other, j) =>
          i === j ||
          !isWithin(other.subject, subject) ||
          (other.subject.length === subject.length && i < j),
      ),
    )
    .map(({ place }) => place);
}

/** One change is about what the other one is about, or about a part of it. */
export function isSamePlace(mode: boolean | MergeMode, a: Path, b: Path): boolean {
  const { subjectOf } = formatOf(mode);
  return overlap(subjectOf(a), subjectOf(b));
}

/** `a` is about all of what `b` is about (not merely a child inside `b`). */
export function coversPlace(mode: boolean | MergeMode, a: Path, b: Path): boolean {
  const { subjectOf } = formatOf(mode);
  return isWithin(subjectOf(a), subjectOf(b));
}

/** What people decide as one, given the versions they choose from. */
const decidedAs = (format: Format<Content>, path: Path, versions: readonly Content[]) =>
  format.replacedAt(path, versions) ?? format.placeOf(path);

/** What leads from one version to another. */
export const changesBetween = (
  file: string,
  mode: boolean | MergeMode,
  from: Content | undefined,
  to: Content | undefined,
): readonly DocumentOp[] => formatOf(mode).diff(file, from, to);

/** The content with the `after` of every change that still has a place in it. */
export function withChanges(
  mode: boolean | MergeMode,
  content: Content | undefined,
  ops: readonly Pick<DocumentOp, "path" | "after">[],
): Content | undefined {
  const { put } = formatOf(mode);
  return ops.reduce((now, { path, after }) => {
    const done = put(now, path, after);
    return done ? done.content : now;
  }, content);
}

/** Another version of a file, with what has been written to `disk`. */
export function withWritten(
  mode: boolean | MergeMode,
  content: Content | undefined,
  disk: Content | undefined,
  ops: readonly DocumentOp[],
): Content | undefined {
  const next = withChanges(mode, content, ops);
  const has = (version: Content | undefined, entity: Path) =>
    getData(version, [...entity, "parent"]) !== undefined;
  // A part of an added entity that was not there would be something about one of the prefab.
  const parts = ops
    .flatMap(({ path }) => path.map((_, i) => path.slice(0, i)))
    .filter((path) => path.at(-2) === "added" && has(disk, path) && !has(content, path))
    .filter((path) => !dataEqual(getData(next, path), getData(disk, path)));
  const without = parts.map((path) => ({ path, after: getData(content, path) }));
  return withChanges(mode, next, without);
}

/** The changes from `base` to one of the sides, with what they are about. */
function changesOf(
  file: string,
  mode: boolean | MergeMode,
  versions: Versions,
  side: "editor" | "disk",
) {
  const { base, editor, disk } = versions;
  const format = formatOf(mode);
  return format.diff(file, base, versions[side]).map((op) => ({
    op,
    subject: format.subjectOf(decidedAs(format, op.path, [base, editor, disk])),
  }));
}

/**
 * What is left to decide: where the disk is not as in `base`, and the editor has something else than the disk. That the
 * editor has what is in `base` does not answer it: the person may have undone an edit. The empty path stands for the whole
 * file.
 */
export function openPlaces(
  file: string,
  mode: boolean | MergeMode,
  versions: Versions,
): readonly Path[] {
  const { base, editor, disk } = versions;
  if (isRowOrderedMode(mode) && isDataObject(base) && isDataObject(editor) && isDataObject(disk)) {
    const orderResult = mergeTableOrder(base, editor, disk);
    if (orderResult.orderConflict || orderResult.positionConflicts.length > 0) {
      return [[]];
    }
    const stripped: Versions = {
      base: stripRowOrder(base),
      editor: stripRowOrder(editor),
      disk: stripRowOrder(disk),
    };
    const atomicSet = new Set(orderResult.atomicRowConflicts);
    const colPlaces = openPlaces(file, "data", stripped).map((place) => {
      const id = place[0];
      if (id !== undefined && atomicSet.has(id)) return [id];
      return place;
    });
    for (const id of atomicSet) colPlaces.push([id]);
    return outermost(DATA as Format<Content>, colPlaces);
  }
  const format = formatOf(mode);
  const subjects = changesOf(file, mode, versions, "disk").map(({ subject }) => subject);
  const different = format
    .diff(file, editor, disk)
    .map(({ path }) => decidedAs(format, path, [editor, disk]))
    .filter((place) => {
      const subject = format.subjectOf(place);
      return subjects.some((other) => overlap(other, subject));
    });
  return outermost(format, different);
}

/**
 * The editor's version with what only the disk has changed since `base`. Where both did, it has what the editor had, and
 * also in `asked`: places that were open before. What comes of it may not be a valid document.
 */
export function merge(
  file: string,
  mode: boolean | MergeMode,
  versions: Versions,
  asked: readonly Path[],
): Content {
  const { base, editor, disk } = versions;
  if (isRowOrderedMode(mode) && isDataObject(base) && isDataObject(editor) && isDataObject(disk)) {
    const orderResult = mergeTableOrder(base, editor, disk);
    if (orderResult.orderConflict || orderResult.positionConflicts.length > 0) {
      // Whole-table order / anchor / position conflict: keep `editor` intact so `openPlaces`
      // preserves the exact three-way conflict until explicitly resolved (never swallow deleted anchors).
      return editor;
    }
    const stripped: Versions = {
      base: stripRowOrder(base),
      editor: stripRowOrder(editor),
      disk: stripRowOrder(disk),
    };
    const mergedCols = merge(file, "data", stripped, asked);
    if (!isDataObject(mergedCols)) return mergedCols;
    const present = new Set(Object.keys(mergedCols));
    const finalOrder = orderResult.order.filter((id) => present.has(id));
    const placed = new Set(finalOrder);
    // Preserve any row kept by `editor` while deleted by `disk` (delete-vs-edit conflict).
    const editorOrder = orderedRowIds(editor);
    for (const id of editorOrder) {
      if (!present.has(id) || placed.has(id)) continue;
      const idx = editorOrder.indexOf(id);
      let insertAt = finalOrder.length;
      for (let j = idx + 1; j < editorOrder.length; j++) {
        const nextIdx = finalOrder.indexOf(editorOrder[j]!);
        if (nextIdx >= 0) {
          insertAt = nextIdx;
          break;
        }
      }
      finalOrder.splice(insertAt, 0, id);
      placed.add(id);
    }
    for (const id of Object.keys(mergedCols).sort(compareKeys)) {
      if (!placed.has(id)) finalOrder.push(id);
    }
    const out: Record<string, DataValue> = {};
    for (let i = 0; i < finalOrder.length; i++) {
      const id = finalOrder[i]!;
      const row = own(mergedCols, id);
      out[id] = isDataObject(row) ? { ...row, $row: i } : (row as DataValue);
    }
    return out;
  }
  const questions = asked.map(formatOf(mode).subjectOf);
  const mine = changesOf(file, mode, versions, "editor").map(({ subject }) => subject);
  const theirs = changesOf(file, mode, versions, "disk");
  const touched = theirs.flatMap(({ subject }) =>
    [...mine, ...questions]
      .filter((other) => overlap(other, subject))
      .map((other) => (other.length < subject.length ? other : subject)),
  );
  const alone = theirs.filter(({ subject }) => !touched.some((other) => overlap(other, subject)));
  const ops = alone.map(({ op }) => op);
  return withChanges(mode, versions.editor, ops) as Content;
}

/** `content` with what `from` has at these places, which are from `openPlaces`. */
export function withValues(
  mode: boolean | MergeMode,
  content: Content,
  from: Content,
  places: readonly Path[],
): Content {
  const ops = places
    .flatMap((place) => removalOf(mode, place, [content, from]) ?? [place])
    .map((path) => {
      let after = getData(from, path);
      if (isRowOrderedMode(mode) && path.length === 1 && isDataObject(after)) {
        const existing = getData(content, path);
        const existingWeight = isDataObject(existing) ? own(existing, "$row") : undefined;
        if (typeof existingWeight === "number" && Number.isFinite(existingWeight)) {
          after = { ...after, $row: existingWeight };
        }
      }
      return { path, after };
    });
  return withChanges(mode, content, ops) as Content;
}

/**
 * In `base`, for a place that is open although the value that `base` had there is the one on disk: usually none. Also for a
 * parent in `added` that it does not have, because without one that is not an entity.
 */
export const UNSEEN = "\0unseen";

/** The next `base`, if only the places in `open` are left to decide. */
export function settled(
  mode: boolean | MergeMode,
  base: Content,
  disk: Content,
  open: readonly Path[],
): Content {
  return open.reduce((content, place) => {
    const next = withValues(mode, content, base, [place]);
    const value = valueAt(mode, next, place);
    const isShapeless =
      value === undefined && place.at(-1) === "parent" && place.at(-3) === "added";
    return isShapeless || dataEqual(value, valueAt(mode, disk, place))
      ? (withChanges(mode, content, [{ path: place, after: UNSEEN }]) as Content)
      : next;
  }, disk);
}
