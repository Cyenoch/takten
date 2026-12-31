import { locate } from "@takten/commands";
import {
  compareKeys,
  componentsOf,
  visualComponentsOf,
  DocumentError,
  isObject,
  layerOf,
  own,
  type ComponentMap,
  type ComponentRegistry,
  type JsonValue,
  type ResolvedDocument,
  type ResolvedEntity,
  type SourceDocument,
} from "@takten/scene";

import { parseQuery, QueryError, type EntityQuery } from "../query";
import { Store } from "./store";

/** One row of the entity list. */
export interface EntityRow {
  /** The entity that carries the components, e.g. `slime-a/body`. */
  readonly id: string;
  /** The id that commands about the entity itself take: `slime-a` for the root of that instance. */
  readonly ownId: string;
  readonly name: string;
  readonly depth: number;
  readonly hasChildren: boolean;
  /** It is the root of a prefab instance. */
  readonly isInstance: boolean;
  /** A prefab created it, not this document: it cannot be renamed or moved here. */
  readonly inherited: boolean;
  /** Only there because something below it matches the query. */
  readonly isContext: boolean;
}

/** A branch temporarily replaces manual hiding. A group narrows the existing view. */
export type EntitySoloState =
  | { readonly kind: "branch"; readonly target: string; readonly prevHidden: ReadonlySet<string> }
  | { readonly kind: "group"; readonly target: string; readonly members: ReadonlySet<string> };

/** Editor-only per-file visibility & lock state; strictly transient and never touches ECS world state. */
export interface EntityViewFlags {
  readonly hidden: ReadonlySet<string>;
  readonly locked: ReadonlySet<string>;
  readonly solo: EntitySoloState | null;
}

const EMPTY_FLAGS: EntityViewFlags = { hidden: new Set(), locked: new Set(), solo: null };

export const entityViewFlags = new Store<{
  readonly byFile: Readonly<Record<string, EntityViewFlags>>;
}>({
  byFile: {},
});

export function flagsForFile(file: string | null): EntityViewFlags {
  if (file === null) return EMPTY_FLAGS;
  return entityViewFlags.state.byFile[file] ?? EMPTY_FLAGS;
}

function updateFileFlags(
  file: string,
  updater: (current: EntityViewFlags) => EntityViewFlags,
): void {
  const prev = entityViewFlags.state.byFile;
  const current = prev[file] ?? EMPTY_FLAGS;
  const nextFlags = updater(current);
  const nextByFile = { ...prev };
  if (nextFlags.hidden.size === 0 && nextFlags.locked.size === 0 && nextFlags.solo === null) {
    delete nextByFile[file];
  } else {
    nextByFile[file] = nextFlags;
  }
  entityViewFlags.set({ byFile: nextByFile });
}

/** Clears transient view flags for a single document when leaving/closing it. */
export function clearDocumentViewFlags(file: string): void {
  if (!Object.hasOwn(entityViewFlags.state.byFile, file)) return;
  const nextByFile = { ...entityViewFlags.state.byFile };
  delete nextByFile[file];
  entityViewFlags.set({ byFile: nextByFile });
}

/** Removes any entity IDs from `file`'s transient view flags that no longer exist in `resolved`. */
export function pruneEntityViewFlags(
  file: string,
  resolved: Pick<ResolvedDocument, "entities">,
): void {
  const current = entityViewFlags.state.byFile[file];
  if (!current) return;
  const pruneSet = (ids: ReadonlySet<string>): Set<string> | null => {
    let changed = false;
    const kept = new Set<string>();
    for (const id of ids) {
      if (resolved.entities.has(id)) kept.add(id);
      else changed = true;
    }
    return changed ? kept : null;
  };
  const nextHidden = pruneSet(current.hidden);
  const nextLocked = pruneSet(current.locked);
  let hidden = nextHidden ?? current.hidden;
  let solo = current.solo;
  if (solo?.kind === "branch") {
    const prior = pruneSet(solo.prevHidden);
    if (!resolved.entities.has(solo.target)) {
      hidden = prior ?? solo.prevHidden;
      solo = null;
    } else if (prior) solo = { ...solo, prevHidden: prior };
  } else if (solo) {
    const members = groupMembers(resolved, solo.target);
    if (!members.size) solo = null;
    else if (
      members.size !== solo.members.size ||
      Array.from(solo.members).some((id) => !members.has(id))
    ) {
      solo = { ...solo, members };
    }
  }
  if (!nextHidden && !nextLocked && solo === current.solo) return;
  updateFileFlags(file, () => ({ hidden, locked: nextLocked ?? current.locked, solo }));
}

export interface ViewFlagsLifecycleEditor {
  readonly ui: {
    readonly state: { readonly file: string | null };
    subscribe(listener: () => void): () => void;
  };
  readonly connection: {
    readonly state: { readonly documents: ReadonlyMap<string, SourceDocument> };
    subscribe(listener: () => void): () => void;
  };
  sourceDocument(file: string): ResolvedDocument;
}

const boundViewFlagsEditors = new WeakMap<object, () => void>();

/**
 * Binds document-switch cleanup and deleted-entity pruning for transient Hierarchy view flags
 * to an Effect-managed `EditorService` lifecycle so flags clear/prune even when panels are unmounted.
 */
export function bindDocumentViewFlagsLifecycle(editor: ViewFlagsLifecycleEditor): () => void {
  const existing = boundViewFlagsEditors.get(editor);
  if (existing) return existing;

  let prevFile: string | null = editor.ui.state.file;
  let prevDocs = editor.connection.state.documents;
  let previous: ResolvedDocument | undefined;

  const reconcile = () => {
    const nextFile = editor.ui.state.file;
    const nextDocs = editor.connection.state.documents;
    if (prevFile !== null && prevFile !== nextFile) {
      clearDocumentViewFlags(prevFile);
    }
    if (nextDocs !== prevDocs) {
      for (const file of prevDocs.keys()) {
        if (!nextDocs.has(file)) clearDocumentViewFlags(file);
      }
    }
    if (nextFile !== null) {
      if (!nextDocs.has(nextFile)) {
        clearDocumentViewFlags(nextFile);
      } else {
        try {
          const resolved = editor.sourceDocument(nextFile);
          if (resolved !== previous) pruneEntityViewFlags(nextFile, resolved);
          previous = resolved;
        } catch (error) {
          if (!(error instanceof DocumentError)) throw error;
        }
      }
    }
    prevFile = nextFile;
    prevDocs = nextDocs;
  };

  const stopUi = editor.ui.subscribe(reconcile);
  const stopConn = editor.connection.subscribe(reconcile);
  reconcile();
  const dispose = () => {
    stopUi();
    stopConn();
    boundViewFlagsEditors.delete(editor);
  };
  boundViewFlagsEditors.set(editor, dispose);
  return dispose;
}

export type HierarchyFlagContext =
  | (Pick<ResolvedDocument, "entities"> & { readonly instances?: ResolvedDocument["instances"] })
  | null;

function hasHierarchyFlag(
  flagged: ReadonlySet<string>,
  resolved: HierarchyFlagContext,
  id: string,
): boolean {
  if (flagged.size === 0) return false;
  const hasAncestorFlag = (startId: string): boolean => {
    let at: string | null = startId;
    while (at !== null) {
      if (flagged.has(at)) return true;
      at = resolved?.entities.get(at)?.parent ?? null;
    }
    return false;
  };
  if (hasAncestorFlag(id)) return true;
  if (resolved?.instances) {
    const root = outermost({ entities: resolved.entities, instances: resolved.instances }, id);
    if (root !== id && hasAncestorFlag(root)) return true;
  }
  return false;
}

export function isEntityHiddenDirect(file: string | null, id: string): boolean {
  return flagsForFile(file).hidden.has(id);
}

export function isEntityLockedDirect(file: string | null, id: string): boolean {
  return flagsForFile(file).locked.has(id);
}

/** True when `id`, any parent ancestor, or its outermost prefab root is hidden in the editor. */
export function isEntityHidden(
  file: string | null,
  resolved: HierarchyFlagContext,
  id: string,
  live = false,
): boolean {
  const { hidden, solo } = flagsForFile(file);
  return (
    (!live && solo?.kind === "group" && !solo.members.has(id)) ||
    hasHierarchyFlag(hidden, resolved, id)
  );
}

/** True when `id`, any parent ancestor, or its outermost prefab root is locked in the editor. */
export function isEntityLocked(
  file: string | null,
  resolved: HierarchyFlagContext,
  id: string,
): boolean {
  return hasHierarchyFlag(flagsForFile(file).locked, resolved, id);
}

/** Common viewport visibility policy: visible when neither `id`, ancestors, nor prefab root is hidden. */
export function isViewportVisible(
  file: string | null,
  resolved: HierarchyFlagContext,
  id: string,
  live = false,
): boolean {
  return !isEntityHidden(file, resolved, id, live);
}

/** Common viewport edit eligibility policy: eligible for picking, active outlines, and edit handles when visible and unlocked. */
export function isViewportEditable(
  file: string | null,
  resolved: HierarchyFlagContext,
  id: string,
  live = false,
): boolean {
  return !isEntityHidden(file, resolved, id, live) && !isEntityLocked(file, resolved, id);
}

export function toggleEntityHidden(file: string, id: string): void {
  updateFileFlags(file, (current) => {
    const hidden = new Set(current.hidden);
    if (hidden.has(id)) hidden.delete(id);
    else hidden.add(id);
    return { ...current, hidden, solo: current.solo?.kind === "group" ? current.solo : null };
  });
}

export function setEntityHidden(file: string, ids: readonly string[], hiddenValue: boolean): void {
  updateFileFlags(file, (current) => {
    const hidden = new Set(current.hidden);
    for (const id of ids) {
      if (hiddenValue) hidden.add(id);
      else hidden.delete(id);
    }
    return { ...current, hidden, solo: current.solo?.kind === "group" ? current.solo : null };
  });
}

export function toggleEntityLocked(file: string, id: string): void {
  updateFileFlags(file, (current) => {
    const locked = new Set(current.locked);
    if (locked.has(id)) locked.delete(id);
    else locked.add(id);
    return { ...current, locked };
  });
}

export function setEntityLocked(file: string, ids: readonly string[], lockedValue: boolean): void {
  updateFileFlags(file, (current) => {
    const locked = new Set(current.locked);
    for (const id of ids) {
      if (lockedValue) locked.add(id);
      else locked.delete(id);
    }
    return { ...current, locked };
  });
}

/** Match the per-component precedence of the editor's merged scene. */
export function previewComponent(entity: ResolvedEntity, name: string) {
  return entity.presentation?.[name] ?? entity.components[name];
}

const spatialDrawables = ["Primitive3D", "Model3D", "Terrain3D", "Billboard3D"];

function drawableGroup(entity: ResolvedEntity) {
  const chunk = previewComponent(entity, "VisibilityRange3D")?.chunk;
  if (typeof chunk !== "string") return;
  return spatialDrawables.some((name) => previewComponent(entity, name)) ? chunk : undefined;
}

/** References in a resolved document already identify the particular prefab occurrence. */
export function visibilityGroupOf(resolved: Pick<ResolvedDocument, "entities">, id: string) {
  const entity = resolved.entities.get(id);
  const group = entity && drawableGroup(entity);
  return group && resolved.entities.has(group) ? group : undefined;
}

function groupMembers(resolved: Pick<ResolvedDocument, "entities">, target: string) {
  const members = new Set<string>();
  if (resolved.entities.has(target)) {
    for (const part of resolved.entities.values()) {
      if (drawableGroup(part) === target) members.add(part.id);
    }
  }
  return members;
}

export function leaveSolo(file: string) {
  updateFileFlags(file, (current) => ({
    ...current,
    hidden: current.solo?.kind === "branch" ? current.solo.prevHidden : current.hidden,
    solo: null,
  }));
}

export function soloEntityVisibility(
  file: string,
  resolved: Pick<ResolvedDocument, "entities">,
  id: string,
  kind: EntitySoloState["kind"] = "branch",
): void {
  if (!resolved.entities.has(id)) return;
  const current = flagsForFile(file);
  const target = kind === "group" ? visibilityGroupOf(resolved, id) : id;
  if (!target) return;
  if (current.solo?.kind === kind && current.solo.target === target) return leaveSolo(file);
  const prevHidden = current.solo?.kind === "branch" ? current.solo.prevHidden : current.hidden;
  if (kind === "group") {
    const members = groupMembers(resolved, target);
    updateFileFlags(file, (latest) => ({
      ...latest,
      hidden: prevHidden,
      solo: { kind, target, members },
    }));
    return;
  }

  const keepVisible = new Set<string>([id]);
  let up = resolved.entities.get(id)?.parent ?? null;
  while (up !== null) {
    keepVisible.add(up);
    up = resolved.entities.get(up)?.parent ?? null;
  }
  let added = true;
  while (added) {
    added = false;
    for (const entity of resolved.entities.values()) {
      if (entity.parent !== null && keepVisible.has(entity.parent) && !keepVisible.has(entity.id)) {
        let walk: string | null = entity.id;
        while (walk !== null && walk !== id) walk = resolved.entities.get(walk)?.parent ?? null;
        if (walk === id) {
          keepVisible.add(entity.id);
          added = true;
        }
      }
    }
  }
  const topOthers: string[] = [];
  for (const entity of resolved.entities.values()) {
    if (keepVisible.has(entity.id)) continue;
    if (entity.parent === null || keepVisible.has(entity.parent)) topOthers.push(entity.id);
  }
  updateFileFlags(file, (latest) => ({
    ...latest,
    hidden: new Set<string>(topOthers),
    solo: { kind, target, prevHidden },
  }));
}

export function clearEntityFlags(file: string, which: "hidden" | "locked" | "all" = "all"): void {
  updateFileFlags(file, (current) => ({
    hidden: which === "hidden" || which === "all" ? new Set() : current.hidden,
    locked: which === "locked" || which === "all" ? new Set() : current.locked,
    solo: which === "hidden" || which === "all" ? null : current.solo,
  }));
}

export function resetAllEntityViewFlags(): void {
  entityViewFlags.set({ byFile: {} });
}

export const ENTITY_DRAG_TYPE = "application/x-engine-entities";

export interface EntityDragPayload {
  readonly kind: "takten.entities";
  readonly editorId: string;
  readonly file: string;
  readonly entityIds: readonly string[];
}

const WINDOW_DRAG_SCOPE =
  typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `win-${Math.random().toString(36).slice(2)}`;
let nextEditorDragSeq = 0;
const editorDragIds = new WeakMap<object, string>();

/** Stable per-editor drag origin identifier so cross-editor drops are rejected. */
export function editorDragId(editor: object): string {
  let id = editorDragIds.get(editor);
  if (id === undefined) {
    nextEditorDragSeq += 1;
    id = `${WINDOW_DRAG_SCOPE}:${nextEditorDragSeq}`;
    editorDragIds.set(editor, id);
  }
  return id;
}

let activeEntityDrag: EntityDragPayload | null = null;

/** Begins an internal entity drag carrying editor identity, source file, and entity IDs. */
export function startEntityDrag(
  event: {
    readonly dataTransfer: DataTransfer;
    readonly currentTarget: EventTarget | null;
  },
  payload: Omit<EntityDragPayload, "kind">,
): void {
  const full: EntityDragPayload = { kind: "takten.entities", ...payload };
  activeEntityDrag = full;
  event.dataTransfer.setData(ENTITY_DRAG_TYPE, JSON.stringify(full));
  event.dataTransfer.effectAllowed = "linkMove";
  event.currentTarget?.addEventListener("dragend", clearEntityDrag, { once: true });
}

export function clearEntityDrag(): void {
  activeEntityDrag = null;
}

function parseEntityDragPayload(raw: string): EntityDragPayload | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!isObject(parsed) || parsed["kind"] !== "takten.entities") return null;
    if (typeof parsed["editorId"] !== "string" || typeof parsed["file"] !== "string") return null;
    const rawIds = parsed["entityIds"];
    if (!Array.isArray(rawIds) || rawIds.length === 0) return null;
    const entityIds = rawIds.filter((id): id is string => typeof id === "string" && id.length > 0);
    if (entityIds.length !== rawIds.length) return null;
    return {
      kind: "takten.entities",
      editorId: parsed["editorId"],
      file: parsed["file"],
      entityIds,
    };
  } catch {
    return null;
  }
}

/** Reads and validates an entity drag against the expected editor instance and open document file. */
export function readEntityDrag(
  event: { readonly dataTransfer: DataTransfer },
  expected: { readonly editorId: string; readonly file: string },
): readonly string[] | null {
  if (!event.dataTransfer.types.includes(ENTITY_DRAG_TYPE)) return null;
  const raw = event.dataTransfer.getData(ENTITY_DRAG_TYPE);
  const payload = raw !== "" ? parseEntityDragPayload(raw) : activeEntityDrag;
  if (!payload) return null;
  if (payload.editorId !== expected.editorId || payload.file !== expected.file) return null;
  return payload.entityIds.length > 0 ? payload.entityIds : null;
}

const knownRoots = new WeakMap<ResolvedDocument, ReadonlyMap<string, string>>();

/** Instance ids by root entity; for nested instances that share a root, the outermost one. */
export function instanceRoots(resolved: ResolvedDocument): ReadonlyMap<string, string> {
  const known = knownRoots.get(resolved);
  if (known) return known;
  const roots = new Map<string, string>();
  for (const [instance, root] of resolved.instances) {
    const other = roots.get(root);
    if (other === undefined || instance.length < other.length) roots.set(root, instance);
  }
  knownRoots.set(resolved, roots);
  return roots;
}

/** What the interface calls an entity: the root of an instance goes by the name of the instance. */
export const entityName = (resolved: ResolvedDocument, id: string): string =>
  instanceRoots(resolved).get(id) ?? id;

/** What a running game spawned has a number for a name. */
export const isSpawned = (id: string): boolean => id.startsWith("#");

/** The root of the outermost prefab instance the entity is in, or the entity itself. */
export function outermost(
  { entities, instances }: Pick<ResolvedDocument, "entities" | "instances">,
  id: string,
): string {
  if (isSpawned(id)) {
    // The game does not know what it was made of, only what hangs on what.
    const parent = entities.get(id)?.parent ?? null;
    return parent !== null && isSpawned(parent) ? outermost({ entities, instances }, parent) : id;
  }
  for (let end = id.indexOf("/"); end >= 0; end = id.indexOf("/", end + 1)) {
    const root = instances.get(id.slice(0, end));
    if (root !== undefined) return root;
  }
  return id;
}

const spawnedParents = new WeakMap<ResolvedDocument, ReadonlySet<string>>();

/** Entities whose children were all created by a running game. */
function onlySpawnedChildren(resolved: ResolvedDocument): ReadonlySet<string> {
  const known = spawnedParents.get(resolved);
  if (known) return known;
  const hasSpawned = new Set<string>();
  const hasAuthored = new Set<string>();
  for (const { id, parent } of resolved.entities.values()) {
    if (parent === null) continue;
    (isSpawned(id) ? hasSpawned : hasAuthored).add(parent);
  }
  for (const id of hasAuthored) hasSpawned.delete(id);
  spawnedParents.set(resolved, hasSpawned);
  return hasSpawned;
}

/**
 * Whether the list starts with it folded: prefab instances, what a running game has made, and entities whose only
 * children were created by the running game. What is inside of them is rarely what somebody looks for.
 */
export function startsFolded(resolved: ResolvedDocument, id: string): boolean {
  if (isSpawned(id)) return outermost(resolved, id) === id;
  return (
    id !== resolved.root &&
    (instanceRoots(resolved).has(id) || onlySpawnedChildren(resolved).has(id))
  );
}

/** The document as an indented list. Ancestors of a match stay visible, whether or not they match. */
export function entityRows(
  document: SourceDocument,
  resolved: ResolvedDocument,
  matches: (id: string) => boolean,
  isCollapsed: (id: string) => boolean,
): EntityRow[] {
  const roots = instanceRoots(resolved);
  const children = new Map<string | null, string[]>();
  for (const { id, parent } of resolved.entities.values()) {
    const list = children.get(parent);
    if (list) list.push(id);
    else children.set(parent, [id]);
  }
  const ownId = (id: string) => roots.get(id) ?? id;
  for (const list of children.values()) {
    // The others stay where they were.
    list.sort(
      (a, b) => Number(isSpawned(a)) - Number(isSpawned(b)) || compareKeys(ownId(a), ownId(b)),
    );
  }

  const matched = new Set<string>();
  const visible = new Set<string>();
  for (const { id } of resolved.entities.values()) {
    if (!matches(id)) continue;
    matched.add(id);
    let at: string | null = id;
    while (at !== null && !visible.has(at)) {
      visible.add(at);
      at = resolved.entities.get(at)?.parent ?? null;
    }
  }

  const rows: EntityRow[] = [];
  const visit = (parent: string | null, depth: number) => {
    for (const id of children.get(parent) ?? []) {
      if (!visible.has(id)) continue;
      const own = ownId(id);
      const below = (children.get(id) ?? []).filter((child) => visible.has(child));
      rows.push({
        id,
        ownId: own,
        name: own.slice(own.lastIndexOf("/") + 1),
        depth,
        hasChildren: below.length > 0,
        isInstance: roots.has(id),
        inherited: locate(document, own)?.kind !== "own",
        isContext: !matched.has(id),
      });
      if (below.length > 0 && !isCollapsed(id)) visit(id, depth + 1);
    }
  };
  visit(null, 0);
  return rows;
}

/** Resolves `id` to itself if displayed in `rows`, otherwise its nearest visible collapsed ancestor in `rows`. */
export function visibleRowIdFor(
  rows: readonly Pick<EntityRow, "id">[],
  resolved: Pick<ResolvedDocument, "entities">,
  id: string | null,
): string | null {
  if (id === null || rows.length === 0) return null;
  const visible = new Set(rows.map((r) => r.id));
  let at: string | null = id;
  while (at !== null) {
    if (visible.has(at)) return at;
    at = resolved.entities.get(at)?.parent ?? null;
  }
  return null;
}

/** Inclusive range of row ids between `from` and `to` in displayed order. */
export function rangeBetween(
  rows: readonly Pick<EntityRow, "id">[],
  from: string | null,
  to: string,
): string[] {
  const a = rows.findIndex((row) => row.id === from);
  const b = rows.findIndex((row) => row.id === to);
  if (a < 0 || b < 0) return [to];
  return rows.slice(Math.min(a, b), Math.max(a, b) + 1).map((row) => row.id);
}

/** Computes next anchor-based Shift+ArrowUp / Shift+ArrowDown selection so reversing direction contracts selection. */
export function stepShiftSelection(
  rows: readonly Pick<EntityRow, "id">[],
  state: {
    readonly selection: readonly string[];
    readonly anchor: string | null;
    readonly cursor: string | null;
  },
  direction: "up" | "down",
): {
  readonly selection: readonly string[];
  readonly anchor: string;
  readonly cursor: string;
} | null {
  if (rows.length === 0) return null;
  const currentCursor = state.cursor ?? state.selection.at(-1) ?? null;
  const at = currentCursor === null ? -1 : rows.findIndex((row) => row.id === currentCursor);
  const target =
    at < 0
      ? direction === "down"
        ? rows[0]
        : rows.at(-1)
      : direction === "down"
        ? (rows[at + 1] ?? rows[at])
        : (rows[at - 1] ?? rows[at]);
  if (!target) return null;
  const anchor =
    state.anchor !== null && rows.some((row) => row.id === state.anchor)
      ? state.anchor
      : currentCursor !== null && rows.some((row) => row.id === currentCursor)
        ? currentCursor
        : target.id;
  return {
    selection: rangeBetween(rows, anchor, target.id),
    anchor,
    cursor: target.id,
  };
}

export interface HierarchyReparentPlan {
  readonly parent: string | null;
  readonly entityIds: readonly string[];
}

/** Collapses dragged own IDs so descendants whose ancestor is also dragged are omitted. */
export function topDraggedEntityIds(
  resolved: Pick<ResolvedDocument, "entities" | "instances">,
  draggedOwnIds: readonly string[],
): string[] {
  const seen = [...new Set(draggedOwnIds)];
  const resolvedSet = new Set(seen.map((id) => resolved.instances.get(id) ?? id));
  return seen.filter((ownId) => {
    const start = resolved.instances.get(ownId) ?? ownId;
    let at = resolved.entities.get(start)?.parent ?? null;
    while (at !== null) {
      if (resolvedSet.has(at)) return false;
      at = resolved.entities.get(at)?.parent ?? null;
    }
    return true;
  });
}

/** True if `targetOwnId` is one of `draggedOwnIds` or any descendant of them. */
export function isDescendantOrSelf(
  resolved: Pick<ResolvedDocument, "entities" | "instances">,
  draggedOwnIds: readonly string[],
  targetOwnId: string | null,
): boolean {
  if (targetOwnId === null || draggedOwnIds.length === 0) return false;
  const draggedResolved = new Set(draggedOwnIds.map((id) => resolved.instances.get(id) ?? id));
  let at: string | null = resolved.instances.get(targetOwnId) ?? targetOwnId;
  while (at !== null) {
    if (draggedResolved.has(at)) return true;
    at = resolved.entities.get(at)?.parent ?? null;
  }
  return false;
}

/** Validates whether `draggedOwnIds` can be reparented under `targetParent` without creating cycles or crossing prefab-added boundaries. */
export function canReparentTo(
  source: SourceDocument,
  resolved: Pick<ResolvedDocument, "entities" | "instances" | "root">,
  draggedOwnIds: readonly string[],
  targetParent: string | null,
): boolean {
  if (draggedOwnIds.length === 0) return false;
  if (isDescendantOrSelf(resolved, draggedOwnIds, targetParent)) return false;
  const targetResolved =
    targetParent === null ? null : (resolved.instances.get(targetParent) ?? targetParent);
  if (
    targetParent !== null &&
    !resolved.entities.has(targetParent) &&
    !resolved.instances.has(targetParent)
  ) {
    return false;
  }
  for (const entityId of draggedOwnIds) {
    if (entityId === resolved.root) return false;
    const at = locate(source, entityId);
    if (at?.kind !== "own") return false;
    const inLayer = at.path.at(-2) === "added";
    if (inLayer) {
      if (targetResolved === null) return false;
      const prefix = entityId.slice(0, entityId.lastIndexOf("/") + 1);
      if (!targetResolved.startsWith(prefix)) return false;
    }
  }
  return true;
}

/** Computes a validated reparent plan (used by both dragOver preview and drop commit), or `null` when invalid / no-op. */
export function planHierarchyReparent(
  source: SourceDocument,
  resolved: Pick<ResolvedDocument, "entities" | "instances" | "root">,
  draggedOwnIds: readonly string[],
  targetParent: string | null,
): HierarchyReparentPlan | null {
  const roots = topDraggedEntityIds(resolved, draggedOwnIds);
  if (!canReparentTo(source, resolved, roots, targetParent)) return null;
  const targetParentResolved =
    targetParent === null ? null : (resolved.instances.get(targetParent) ?? targetParent);
  const movable = roots.filter((entityId) => {
    const resolvedId = resolved.instances.get(entityId) ?? entityId;
    const currentParent = resolved.entities.get(resolvedId)?.parent ?? null;
    return currentParent !== targetParent && currentParent !== targetParentResolved;
  });
  if (movable.length === 0) return null;
  return { parent: targetParent, entityIds: movable };
}

/** Sets collapsed state recursively for `id` and all its descendants that have children. */
export function toggleSubtreeFolds(
  resolved: Pick<ResolvedDocument, "entities">,
  folds: ReadonlyMap<string, boolean>,
  id: string,
  collapsed: boolean,
): Map<string, boolean> {
  const next = new Map(folds);
  const children = new Map<string, string[]>();
  for (const entity of resolved.entities.values()) {
    if (entity.parent === null) continue;
    const list = children.get(entity.parent);
    if (list) list.push(entity.id);
    else children.set(entity.parent, [entity.id]);
  }
  const stack = [id];
  while (stack.length > 0) {
    const current = stack.pop() as string;
    const kids = children.get(current) ?? [];
    if (kids.length > 0) {
      next.set(current, collapsed);
      for (const kid of kids) stack.push(kid);
    }
  }
  return next;
}

/** Expands or collapses every entity with children in `resolved`. */
export function setAllFolds(
  resolved: Pick<ResolvedDocument, "entities">,
  collapsed: boolean,
): Map<string, boolean> {
  const next = new Map<string, boolean>();
  const parents = new Set<string>();
  for (const entity of resolved.entities.values()) {
    if (entity.parent !== null) parents.add(entity.parent);
  }
  for (const parent of parents) next.set(parent, collapsed);
  return next;
}

/** What the document itself changes about an entity that comes from a prefab, as it is written in the file. */
export function ownChanges(
  document: SourceDocument,
  id: string,
  visual = false,
): { readonly overrides: ComponentMap; readonly added: ComponentMap } {
  const at = locate(document, id);
  if (at?.kind !== "inherited") return { overrides: {}, added: {} };
  let source: JsonValue | undefined = document;
  for (const key of at.layer) source = isObject(source) ? own(source, key) : undefined;
  if (!isObject(source)) return { overrides: {}, added: {} };
  const layer = layerOf(source);
  const added = own(layer.added, at.key);
  const overrides = own(layer.overrides, at.key) ?? {};
  if (visual)
    return {
      overrides: visualComponentsOf(overrides) ?? {},
      added: (added && visualComponentsOf(added)) || {},
    };
  return {
    overrides: componentsOf(overrides),
    added: added ? componentsOf(added) : {},
  };
}

/** The ids that commands about whole entities take, without entities that are below another one in the list. */
export function commandTargets(resolved: ResolvedDocument, ids: readonly string[]): string[] {
  const roots = instanceRoots(resolved);
  const chosen = new Set(ids);
  return ids
    .filter((id) => {
      let at = resolved.entities.get(id)?.parent ?? null;
      while (at !== null && !chosen.has(at)) at = resolved.entities.get(at)?.parent ?? null;
      return at === null;
    })
    .map((id) => roots.get(id) ?? id);
}

export interface ParsedEntitySearch {
  readonly text: string;
  readonly query: EntityQuery;
  readonly error: QueryError | null;
}

/** Parses an entity search query and keeps the exact text the error offsets belong to. */
export function parseEntitySearch(text: string, registry: ComponentRegistry): ParsedEntitySearch {
  try {
    return { text, query: parseQuery(text, registry), error: null };
  } catch (error) {
    if (!(error instanceof QueryError)) throw error;
    return { text, query: () => true, error };
  }
}

/** The offending token from the parsed query text, or null when there is no ranged error. */
export function queryErrorSlice({ text, error }: ParsedEntitySearch): string | null {
  return error !== null && error.end > error.at ? text.slice(error.at, error.end) : null;
}

/** Resolves the first matching entity row for Enter/ArrowDown against the live search text. */
export function entitySearchTarget(
  document: SourceDocument,
  resolved: ResolvedDocument,
  registry: ComponentRegistry,
  text: string,
  folds: ReadonlyMap<string, boolean>,
  last: string | undefined,
): EntityRow | undefined {
  const { query } = parseEntitySearch(text, registry);
  const isSearch = text.trim() !== "";
  const isFolded = (id: string) => folds.get(id) ?? (!isSearch && startsFolded(resolved, id));
  const matches = (id: string) => {
    const entity = resolved.entities.get(id);
    return entity !== undefined && query(entity);
  };
  const rows = entityRows(document, resolved, matches, isFolded);
  return rows.find((row) => row.id === last && !row.isContext) ?? rows.find((r) => !r.isContext);
}
