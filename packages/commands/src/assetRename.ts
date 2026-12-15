import {
  documentKind,
  DocumentError,
  jsonPointer,
  type DocumentIssue,
  type SourceDocument,
} from "@takten/scene";
import { Effect, Schema } from "effect";

import { assetKeyOf, withKeys, type KeyEdit, type RefEdit, type ValueEdit } from "./assetKeys";
import { projectPath } from "./assetFiles";
import {
  changeFileSlots,
  eachReference,
  fileSlots,
  isWithin,
  type AssetUsers,
  type ChangePath,
  type Reference,
} from "./assetUses";
import { defineCommand } from "./command";
import { getData, isDataObject, setData, type DataRoot, type DataValue } from "./data";
import type { Draft } from "./draft";
import { CommandError } from "./errors";
import { inFolderOnDisk, sameNameOn, type FileMove } from "./moves";
import { writeOps, type DocumentOp } from "./ops";

const refuse = (message: string, issues: readonly DocumentIssue[] = []) =>
  new CommandError({ code: "NOT_ALLOWED", message, issues });

interface PlannedMove {
  readonly sessionPath: string;
  readonly diskPath: string;
  readonly to: string;
}

/**
 * Everything in the folder `from`, or that file. `to` is followed by the way from there to each file as the disk writes it,
 * whatever the session calls it, so the files of one folder stay in one.
 */
function planMoves(
  draft: Draft,
  from: string,
  to: string,
): {
  readonly sessionMoves: readonly FileMove[];
  readonly diskMoves: readonly FileMove[];
} {
  const { disk } = draft;
  const files = new Map<string, string>((disk?.list() ?? []).map((file) => [file, file]));
  for (const file of [...draft.documents.keys(), ...draft.data.keys()]) {
    files.set(disk?.diskPathOf?.(file) ?? file, file);
  }
  const matched = [...files]
    .filter(([diskPath]) => isWithin(from, diskPath))
    .map(([diskPath, sessionPath]): PlannedMove => ({
      sessionPath,
      diskPath,
      to: to + diskPath.slice(from.length),
    }))
    .sort((a, b) => (a.diskPath < b.diskPath ? -1 : 1));

  // Without a disk nobody knows which other files there are; only their references change.
  if (matched.length === 0 && disk)
    throw new CommandError({ code: "NOT_FOUND", message: `there is no ${from}` });

  const unsaved = disk?.unsaved();
  const closed = matched.filter((e) => e.diskPath.endsWith("/"));
  if (closed.length > 0) {
    // Nobody knows which files would stay behind.
    const message = "may not be read";
    throw refuse(
      `${closed.map((e) => e.diskPath).join(", ")} ${message}`,
      closed.map((e) => ({ file: e.diskPath.slice(0, -1), path: "", message })),
    );
  }
  const edited = matched.filter((e) => unsaved?.has(e.sessionPath) || unsaved?.has(e.diskPath));
  if (edited.length > 0) {
    throw new CommandError({
      code: "UNSAVED_FILE",
      message: `save ${edited.map((e) => e.sessionPath).join(", ")} first`,
      issues: edited.map((e) => ({ file: e.sessionPath, path: "", message: "has unsaved edits" })),
    });
  }

  // Files on disk are compared when they are moved: whether `A.png` is `a.png` depends on the disk.
  const leavingSession = new Set(matched.map((e) => e.sessionPath));
  const taken = matched.filter(
    (e) => !leavingSession.has(e.to) && (draft.documents.has(e.to) || draft.data.has(e.to)),
  );
  if (taken.length > 0) {
    throw new CommandError({
      code: "TARGET_EXISTS",
      message: `there already is ${taken.map((move) => move.to).join(", ")}`,
      issues: taken.map((move) => ({ file: move.to, path: "", message: "exists already" })),
    });
  }
  for (const move of matched) {
    const same =
      documentKind(move.sessionPath) === documentKind(move.to) &&
      draft.kindOf(move.sessionPath) === draft.kindOf(move.to);
    if (!same) throw refuse(`${move.to} would be another kind of file than ${move.sessionPath}`);
  }
  const sessionMoves = matched
    .filter((e) => e.sessionPath !== e.to)
    .map((e) => ({ from: e.sessionPath, to: e.to }));
  const diskMoves = disk
    ? matched.filter((e) => e.diskPath !== e.to).map((e) => ({ from: e.diskPath, to: e.to }))
    : [];
  return { sessionMoves, diskMoves };
}

type Content = SourceDocument | DataRoot;

function setIn(file: string, data: DataRoot, at: readonly string[], value: DataValue): DataRoot {
  const next = setData(data, at, value)?.data;
  if (!next) throw new Error(`[commands] ${file} has nothing at ${at.join(".")}`);
  return next;
}

const inAssets = (assetsDir: string, file: string) =>
  assetsDir === "" || file.startsWith(`${assetsDir}/`);

function referencesIn(users: AssetUsers): Map<string, Reference[]> {
  const found = new Map<string, Reference[]>();
  eachReference(users, (reference) => {
    const { file } = reference.use;
    const known = found.get(file);
    if (known) known.push(reference);
    else found.set(file, [reference]);
  });
  return found;
}

/** Collects exact `RefEdit`s and stranded-reference issues for `references` under `change`. */
function collectEdits(
  references: readonly Reference[],
  assetsDir: string,
  change: ChangePath,
): { readonly edits: RefEdit[]; readonly stranded: DocumentIssue[] } {
  const edits: RefEdit[] = [];
  const stranded: DocumentIssue[] = [];
  for (const reference of references) {
    const slots = fileSlots(reference, assetsDir);
    for (const { slot, file } of slots) {
      const to = change(file);
      if (to === file) continue;
      if (reference.kind === "asset" && inAssets(assetsDir, file) && !inAssets(assetsDir, to)) {
        stranded.push({
          file: reference.use.file,
          path: jsonPointer(reference.path),
          message: `names ${file}`,
        });
        continue;
      }
      if (reference.key) {
        edits.push({ kind: "key", objectPath: reference.path.slice(0, -1), from: file, to });
      } else {
        edits.push({
          kind: "value",
          path: reference.path,
          refKind: reference.kind,
          slot,
          from: file,
          to,
        });
      }
    }
  }
  return { edits, stranded };
}

/**
 * Applies concrete `RefEdit`s to `content`. Only slots/keys currently holding `edit.from` are changed to `edit.to`.
 * Returns `DocumentError` if renaming keys collides or normalization rejects the result.
 */
export function applyRefEdits(
  users: Pick<AssetUsers, "data" | "kindOf" | "assetsDir">,
  file: string,
  content: Content,
  edits: readonly RefEdit[],
): Content | DocumentError {
  if (edits.length === 0) return content;
  const { data, kindOf, assetsDir } = users;
  const isDataFile = data.has(file) || kindOf(file) !== undefined;
  let next: Content = content;

  // Value edits first (before key renames change paths).
  const valueGroups = new Map<
    string,
    { path: readonly string[]; refKind: Reference["kind"]; edits: ValueEdit[] }
  >();
  for (const e of edits) {
    if (e.kind !== "value") continue;
    const k = JSON.stringify(e.path);
    const group = valueGroups.get(k);
    if (group) group.edits.push(e);
    else valueGroups.set(k, { path: e.path, refKind: e.refKind, edits: [e] });
  }
  const docOps: DocumentOp[] = [];
  for (const { path: at, refKind, edits: group } of valueGroups.values()) {
    const written = getData(next as DataRoot, at);
    if (typeof written !== "string") continue;
    const after = changeFileSlots({ kind: refKind, written }, assetsDir, (cur, slot) => {
      const hit = group.find((e) => e.slot === slot && e.from === cur);
      return hit ? hit.to : cur;
    });
    if (after === written) continue;
    if (isDataFile) next = setIn(file, next as DataRoot, at, after);
    else docOps.push({ file, path: at, after });
  }
  if (docOps.length > 0) {
    const written = writeOps(new Map([[file, next as SourceDocument]]), docOps);
    if ("failed" in written) throw new Error(`[commands] ${file} changed meanwhile`);
    next = written.documents.get(file) as SourceDocument;
  }

  // Key edits last, deepest object first.
  const keyGroups = new Map<string, { objectPath: readonly string[]; edits: KeyEdit[] }>();
  for (const e of edits) {
    if (e.kind !== "key") continue;
    const k = JSON.stringify(e.objectPath);
    const group = keyGroups.get(k);
    if (group) group.edits.push(e);
    else keyGroups.set(k, { objectPath: e.objectPath, edits: [e] });
  }
  const ordered = [...keyGroups.values()].sort((a, b) => b.objectPath.length - a.objectPath.length);
  try {
    for (const { objectPath, edits: group } of ordered) {
      const keyMap = new Map(
        group.map((e) => [assetKeyOf(e.from, assetsDir), assetKeyOf(e.to, assetsDir)]),
      );
      next = withKeys(
        next as DataRoot,
        [objectPath],
        (k) => keyMap.get(k) ?? k,
        [],
        (at, firstKey, secondKey) => {
          const message = `names both the old and the new path ("${firstKey}" and "${secondKey}")`;
          throw new DocumentError({ issues: [{ file, path: jsonPointer(at), message }] });
        },
      ) as DataRoot;
    }
    if (next === content) return content;
    return kindOf(file)?.normalize(next, file, content as DataRoot) ?? next;
  } catch (error) {
    if (error instanceof DocumentError) return error;
    throw error;
  }
}

/**
 * Verifies that every concrete location in `edits` still holds `edit.from` in `content`.
 * Returns issues naming every mismatched location (empty when all preconditions hold).
 */
export function checkRefEdits(
  content: Content,
  edits: readonly RefEdit[],
  assetsDir: string,
  file: string,
): DocumentIssue[] {
  const issues: DocumentIssue[] = [];
  for (const edit of edits) {
    if (edit.kind === "value") {
      const written = getData(content, edit.path);
      const matches =
        typeof written === "string" &&
        fileSlots({ kind: edit.refKind, written }, assetsDir).some(
          (s) => s.slot === edit.slot && s.file === edit.from,
        );
      if (!matches) {
        issues.push({
          file,
          path: jsonPointer(edit.path),
          message: `expected ${edit.from} here`,
        });
      }
    } else {
      const obj = getData(content, edit.objectPath);
      const fromKey = assetKeyOf(edit.from, assetsDir);
      if (!isDataObject(obj) || !Object.hasOwn(obj, fromKey)) {
        issues.push({
          file,
          path: jsonPointer([...edit.objectPath, fromKey]),
          message: `expected key "${fromKey}" here`,
        });
      }
    }
  }
  return issues;
}

/** Finds exact `RefEdit`s and stranded-reference issues for one valid file under `moves`, without applying them. */
export function findRefEdits(
  users: AssetUsers,
  file: string,
  moves: readonly FileMove[],
): { readonly edits: readonly RefEdit[]; readonly stranded: readonly DocumentIssue[] } {
  if (moves.length === 0) return { edits: [], stranded: [] };
  const targets = new Map(moves.map(({ from, to }) => [from, to]));
  const change: ChangePath = (name) => targets.get(name) ?? name;
  const refs = referencesIn(users).get(file) ?? [];
  return collectEdits(refs, users.assetsDir, change);
}

/**
 * Plans and applies `moves` to one valid file `content`, returning both the exact reversible `RefEdit`s and the resulting
 * content (or `DocumentError` if references would strand outside `assetsDir` or keys would collide).
 */
export function planRefEdits(
  users: AssetUsers,
  file: string,
  content: Content,
  moves: readonly FileMove[],
): { readonly edits: readonly RefEdit[]; readonly content: Content } | DocumentError {
  if (moves.length === 0) return { edits: [], content };
  const { edits, stranded } = findRefEdits(users, file, moves);
  if (stranded.length > 0) return new DocumentError({ issues: stranded });
  if (edits.length === 0) return { edits: [], content };
  const next = applyRefEdits(users, file, content, edits);
  if (next instanceof DocumentError) return next;
  return { edits, content: next };
}

/** Effect version of `applyRefEdits` surfacing `DocumentError` in the typed error channel. */
export function applyRefEditsEffect(
  users: Pick<AssetUsers, "data" | "kindOf" | "assetsDir">,
  file: string,
  content: Content,
  edits: readonly RefEdit[],
): Effect.Effect<Content, DocumentError> {
  return Effect.suspend(() => {
    const result = applyRefEdits(users, file, content, edits);
    return result instanceof DocumentError ? Effect.fail(result) : Effect.succeed(result);
  });
}

/** Effect version of `planRefEdits` surfacing `DocumentError` in the typed error channel. */
export function planRefEditsEffect(
  users: AssetUsers,
  file: string,
  content: Content,
  moves: readonly FileMove[],
): Effect.Effect<{ readonly edits: readonly RefEdit[]; readonly content: Content }, DocumentError> {
  return Effect.suspend(() => {
    const result = planRefEdits(users, file, content, moves);
    return result instanceof DocumentError ? Effect.fail(result) : Effect.succeed(result);
  });
}

export const renameAsset = defineCommand(
  "asset.rename",
  "Renames or moves a file or folder of the project, also scenes and prefabs, and every reference in documents and data files. Code is not changed; `codeUses` finds the lines.",
  Schema.Struct({
    from: projectPath("File or folder, relative to the project, e.g. assets/slime.png"),
    to: projectPath("Its new path, e.g. assets/enemies/slime.png"),
  }),
  (draft, { from, to: wanted }) => {
    const to = inFolderOnDisk(draft.disk, wanted);
    if (from === to) return;
    const spelling = (file: string) => draft.disk?.spelling?.(file) ?? file;
    const source = spelling(from);
    if (to !== source && isWithin(source, to)) throw refuse(`${to} is inside ${from}`);
    const { sessionMoves, diskMoves } = planMoves(draft, source, to);
    const sameName = sameNameOn(draft.disk);
    // A reference can name a file that does not exist, in a folder that moves.
    const change: ChangePath = (file) => {
      if (!isWithin(sameName(source), sameName(file))) return file;
      const spelled = spelling(file);
      return isWithin(source, spelled) ? to + spelled.slice(source.length) : file;
    };

    const collectFileEdits = (users: AssetUsers) => {
      const map = new Map<string, readonly RefEdit[]>();
      const stranded: DocumentIssue[] = [];
      for (const [old, inFile] of referencesIn(users)) {
        const { edits, stranded: bad } = collectEdits(inFile, draft.assetsDir, change);
        stranded.push(...bad);
        if (edits.length > 0) map.set(old, edits);
      }
      if (stranded.length > 0) {
        const message = `${to} is outside ${draft.assetsDir}, where documents cannot name it, but these do: ${stranded.map((i) => i.file).join(", ")}`;
        throw refuse(message, stranded);
      }
      return map;
    };

    const perFile = collectFileEdits(draft);

    // Compute and validate disk-version RefEdits and updated disk contents once up front.
    const diskRefEdits = new Map<string, readonly RefEdit[]>();
    const diskContents = new Map<string, Content>();
    if (draft.disk) {
      const saved = draft.disk.saved();
      const diskUsers: AssetUsers = {
        ...saved,
        registry: draft.registry,
        kindOf: draft.kindOf,
        assetsDir: draft.assetsDir,
      };
      const diskPerFile = collectFileEdits(diskUsers);
      for (const [old, edits] of diskPerFile) {
        const content = (saved.documents.get(old) ?? saved.data.get(old)) as Content;
        const next = applyRefEdits(diskUsers, old, content, edits);
        if (next instanceof DocumentError) throw refuse(`${old} ${next.message}`, next.issues);
        const targetFile = change(old);
        diskRefEdits.set(targetFile, edits);
        if (next !== content) diskContents.set(targetFile, next);
      }
    }

    draft.move(sessionMoves, diskMoves);
    const editorRefEdits = new Map<string, readonly RefEdit[]>();
    for (const [old, edits] of perFile) {
      const file = change(old);
      const content = (draft.documents.get(file) ?? draft.data.get(file)) as Content;
      const next = applyRefEdits(draft, file, content, edits);
      if (next instanceof DocumentError) throw refuse(`${file} ${next.message}`, next.issues);
      editorRefEdits.set(file, edits);
      if (next === content) continue;
      if (draft.data.has(file)) draft.replaceData(file, next as DataRoot);
      else draft.replace(file, next as SourceDocument);
    }
    draft.setRefEdits(editorRefEdits, diskRefEdits, diskContents);
  },
);
