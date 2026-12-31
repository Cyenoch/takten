import {
  ComponentRegistry,
  decodeDocument,
  DocumentError,
  resolveDocument,
  type ResolvedDocument,
  type ResolvedEntity,
  type SourceDocument,
} from "@takten/scene";
import { Primitive3D, VisibilityRange3D } from "@takten/graphics3d";
import { Transform3D } from "@takten/transform";
import { afterEach, expect, test } from "bun:test";
import { Effect, Exit, Scope } from "effect";

import { entityActions } from "./entityActions";

import {
  bindDocumentViewFlagsLifecycle,
  canReparentTo,
  clearDocumentViewFlags,
  editorDragId,
  entityRows,
  entitySearchTarget,
  isDescendantOrSelf,
  isEntityHidden,
  isEntityLocked,
  isViewportEditable,
  isViewportVisible,
  parseEntitySearch,
  planHierarchyReparent,
  pruneEntityViewFlags,
  queryErrorSlice,
  readEntityDrag,
  resetAllEntityViewFlags,
  setAllFolds,
  setEntityHidden,
  setEntityLocked,
  soloEntityVisibility,
  startsFolded,
  startEntityDrag,
  stepShiftSelection,
  toggleEntityHidden,
  toggleSubtreeFolds,
  visibilityGroupOf,
  visibleRowIdFor,
} from "./tree";

function doc(
  entities: readonly [string, string | null][],
  instances: readonly [string, string][] = [],
): ResolvedDocument {
  return {
    file: "scenes/test.scene",
    root: null,
    entities: new Map<string, ResolvedEntity>(
      entities.map(([id, parent]) => [id, { id, parent, components: {}, inherited: null }]),
    ),
    instances: new Map(instances),
    diagnostics: [],
  };
}

test("entities whose children were created by the running game start folded", () => {
  const resolved = doc(
    [
      ["walls", null],
      ["#78", "walls"],
      ["#79", "walls"],
      ["room", null],
      ["lamp", "room"],
      ["#80", "room"],
      ["floor", null],
      ["moth-1/body", null],
      ["moth-1/wing", "moth-1/body"],
    ],
    [["moth-1", "moth-1/body"]],
  );
  expect(startsFolded(resolved, "walls")).toBe(true);
  expect(startsFolded(resolved, "room")).toBe(false);
  expect(startsFolded(resolved, "floor")).toBe(false);
  expect(startsFolded(resolved, "moth-1/body")).toBe(true);
});

test("entity search target uses live text instead of stale selection, and error slice uses parsed text", () => {
  const source: SourceDocument = {
    entities: {
      ambient: { components: {} },
      floor: { components: {} },
      walls: { components: {} },
    },
  };
  const resolved = doc([
    ["ambient", null],
    ["floor", null],
    ["walls", null],
  ]);
  const registry = new ComponentRegistry();

  // While "ambient" is selected and live text is "walls", Enter selects "walls" rather than stale "ambient".
  const target = entitySearchTarget(source, resolved, registry, "walls", new Map(), "ambient");
  expect(target?.id).toBe("walls");

  // Error highlighting slices the parsed query text, not a different live input string.
  const parsed = parseEntitySearch("NoSuchComp.x == 1", registry);
  expect(parsed.error?.code).toBe("unknown-component");
  expect(queryErrorSlice(parsed)).toBe("NoSuchComp");
});

afterEach(() => {
  resetAllEntityViewFlags();
});

test("group solo follows resolved references across branches of just one nested instance", () => {
  const registry = new ComponentRegistry()
    .register(Transform3D)
    .register(Primitive3D)
    .register(VisibilityRange3D);
  const file = "scenes/main.scene";
  const part = { domain: "presentation", Transform3D: {} };
  const member = (parent: string, chunk: string) => ({
    ...part,
    parent,
    Primitive3D: {},
    VisibilityRange3D: { chunk },
  });
  const room = (group: string) =>
    decodeDocument(
      {
        root: "room",
        entities: {
          room: part,
          other: { ...part, parent: "room" },
          desk: member("room", group),
          wall: member("room", "other"),
          chair: member("wall", "room"),
        },
      },
      "room.prefab",
      registry,
    );
  const documents = new Map([
    [
      file,
      decodeDocument(
        { entities: { a: { prefab: "house" }, b: { prefab: "house" } } },
        file,
        registry,
      ),
    ],
    [
      "house.prefab",
      decodeDocument(
        { root: "floor", entities: { floor: { prefab: "room" } } },
        "house.prefab",
        registry,
      ),
    ],
    ["room.prefab", room("room")],
  ]);
  const original = JSON.stringify([...documents]);
  const resolved = resolveDocument(documents, registry, file);
  expect(resolved.diagnostics).toEqual([]);
  const chair = "a/floor/chair";
  const desk = "a/floor/desk";
  expect(visibilityGroupOf(resolved, chair)).toBe("a/floor/room");
  expect(visibilityGroupOf(resolved, "a/floor/room")).toBeUndefined();
  setEntityHidden(file, ["b/floor/desk"], true);
  setEntityLocked(file, [desk], true);
  soloEntityVisibility(file, resolved, chair, "group");
  const visible = (doc: ResolvedDocument) =>
    [...doc.entities.keys()].filter((id) => isViewportVisible(file, doc, id));
  expect(visible(resolved)).toEqual([chair, desk]);
  expect(isViewportVisible(file, resolved, "a/floor/wall", true)).toBe(true);
  expect(isViewportEditable(file, resolved, chair)).toBe(true);
  expect(isViewportEditable(file, resolved, desk)).toBe(false);
  const modified = resolveDocument(
    new Map(documents).set("room.prefab", room("other")),
    registry,
    file,
    resolved,
  );
  pruneEntityViewFlags(file, modified);
  expect(visible(modified)).toEqual([chair]);
  pruneEntityViewFlags(file, resolved);
  expect(visible(resolved)).toEqual([chair, desk]);
  soloEntityVisibility(file, resolved, "b/floor/chair", "group");
  expect(visible(resolved)).toEqual(["b/floor/chair"]);
  soloEntityVisibility(file, resolved, "a/floor/wall");
  soloEntityVisibility(file, resolved, desk, "group");
  expect(visible(resolved)).toEqual([chair, desk]);
  soloEntityVisibility(file, resolved, chair, "group");
  expect(isViewportVisible(file, resolved, "b/floor/desk")).toBe(false);
  expect(isViewportVisible(file, resolved, "a/floor/wall")).toBe(true);
  setEntityHidden(file, ["a/floor/wall"], true);
  soloEntityVisibility(file, resolved, desk, "group");
  expect(visible(resolved)).toEqual([desk]);
  pruneEntityViewFlags(
    file,
    doc([
      [desk, null],
      ["b/floor/desk", null],
      ["new", null],
    ]),
  );
  expect(isViewportVisible(file, resolved, "new")).toBe(true);
  expect(isEntityLocked(file, resolved, desk)).toBe(true);
  expect(isEntityHidden(file, resolved, "b/floor/desk")).toBe(true);
  expect(JSON.stringify([...documents])).toBe(original);
});

test("Shift+ArrowDown then Shift+ArrowUp contracts selection back toward anchor and supports crossing anchor", () => {
  const rows = [{ id: "a" }, { id: "b" }, { id: "c" }, { id: "d" }];
  let state = {
    selection: ["b"] as readonly string[],
    anchor: "b" as string | null,
    cursor: "b" as string | null,
  };

  // Extend downward: b -> c -> d
  const step1 = stepShiftSelection(rows, state, "down")!;
  expect(step1.selection).toEqual(["b", "c"]);
  expect(step1.cursor).toBe("c");
  state = step1;

  const step2 = stepShiftSelection(rows, state, "down")!;
  expect(step2.selection).toEqual(["b", "c", "d"]);
  expect(step2.cursor).toBe("d");
  state = step2;

  // Reverse upward: contracts d -> c -> b
  const step3 = stepShiftSelection(rows, state, "up")!;
  expect(step3.selection).toEqual(["b", "c"]);
  expect(step3.cursor).toBe("c");
  state = step3;

  const step4 = stepShiftSelection(rows, state, "up")!;
  expect(step4.selection).toEqual(["b"]);
  expect(step4.cursor).toBe("b");
  state = step4;

  // Cross anchor upward to a, then contract back down to b
  const step5 = stepShiftSelection(rows, state, "up")!;
  expect(step5.selection).toEqual(["a", "b"]);
  expect(step5.cursor).toBe("a");
  state = step5;

  const step6 = stepShiftSelection(rows, state, "down")!;
  expect(step6.selection).toEqual(["b"]);
  expect(step6.cursor).toBe("b");
});

test("reparent planner rejects cycles and no-ops, collapses descendants, and accepts cross-parent moves", () => {
  const source: SourceDocument = {
    entities: {
      parent: { components: {} },
      child: { parent: "parent", components: {} },
      grandchild: { parent: "child", components: {} },
      sibling: { components: {} },
    },
  };
  const resolved = doc([
    ["parent", null],
    ["child", "parent"],
    ["grandchild", "child"],
    ["sibling", null],
  ]);

  expect(isDescendantOrSelf(resolved, ["parent"], "parent")).toBe(true);
  expect(isDescendantOrSelf(resolved, ["parent"], "child")).toBe(true);
  expect(isDescendantOrSelf(resolved, ["parent"], "grandchild")).toBe(true);
  expect(isDescendantOrSelf(resolved, ["parent"], "sibling")).toBe(false);

  // Cycle targets rejected, same-parent no-op rejected, unparenting child to root allowed.
  expect(canReparentTo(source, resolved, ["parent"], "child")).toBe(false);
  expect(planHierarchyReparent(source, resolved, ["parent"], "grandchild")).toBeNull();
  expect(planHierarchyReparent(source, resolved, ["child"], "parent")).toBeNull();
  expect(planHierarchyReparent(source, resolved, ["child"], null)).toEqual({
    parent: null,
    entityIds: ["child"],
  });
  // Dragging both parent & child collapses descendant `child`.
  expect(planHierarchyReparent(source, resolved, ["parent", "child"], "sibling")).toEqual({
    parent: "sibling",
    entityIds: ["parent"],
  });
});

test("soloEntityVisibility preserves prior manual hidden flags on unsolo and rejects cross-scene/editor drag provenance", () => {
  const file = "scenes/test.scene";
  const resolved = doc([
    ["hero", null],
    ["hero/sword", "hero"],
    ["enemy", null],
    ["enemy/shield", "enemy"],
    ["bg", null],
  ]);

  // Manually hide `enemy` first, then solo & unsolo `hero`: `enemy` must remain hidden!
  setEntityHidden(file, ["enemy"], true);
  soloEntityVisibility(file, resolved, "hero");
  expect(isEntityHidden(file, resolved, "hero")).toBe(false);
  expect(isEntityHidden(file, resolved, "hero/sword")).toBe(false);
  expect(isEntityHidden(file, resolved, "enemy")).toBe(true);
  expect(isEntityHidden(file, resolved, "bg")).toBe(true);

  soloEntityVisibility(file, resolved, "hero");
  expect(isEntityHidden(file, resolved, "enemy")).toBe(true);
  expect(isEntityHidden(file, resolved, "bg")).toBe(false);

  // Deleting an entity prunes its transient view flags so creating a new one with the same ID starts visible/unlocked.
  setEntityLocked(file, ["bg"], true);
  const withoutBg = doc([
    ["hero", null],
    ["hero/sword", "hero"],
    ["enemy", null],
    ["enemy/shield", "enemy"],
  ]);
  pruneEntityViewFlags(file, withoutBg);
  expect(isEntityHidden(file, resolved, "bg")).toBe(false);
  expect(isEntityLocked(file, resolved, "bg")).toBe(false);

  clearDocumentViewFlags(file);
  expect(isEntityHidden(file, resolved, "enemy")).toBe(false);

  // Typed drag provenance validation & moveLink effectAllowed.
  const store = new Map<string, string>();
  const types: string[] = [];
  const dt = {
    types,
    effectAllowed: "",
    setData(type: string, value: string) {
      store.set(type, value);
      if (!types.includes(type)) types.push(type);
    },
    getData(type: string) {
      return store.get(type) ?? "";
    },
  } as unknown as DataTransfer;
  const editorA = {};
  const editorB = {};
  startEntityDrag(
    { dataTransfer: dt, currentTarget: null },
    { editorId: editorDragId(editorA), file: "scenes/a.scene", entityIds: ["hero"] },
  );
  expect(dt.effectAllowed).toBe("linkMove");
  expect(
    readEntityDrag(
      { dataTransfer: dt },
      { editorId: editorDragId(editorA), file: "scenes/a.scene" },
    ),
  ).toEqual(["hero"]);
  expect(
    readEntityDrag(
      { dataTransfer: dt },
      { editorId: editorDragId(editorB), file: "scenes/a.scene" },
    ),
  ).toBeNull();
  expect(
    readEntityDrag(
      { dataTransfer: dt },
      { editorId: editorDragId(editorA), file: "scenes/b.scene" },
    ),
  ).toBeNull();
});

test("toggleSubtreeFolds, setAllFolds, and visibleRowIdFor reflect actual visible hierarchy rows including collapsed endpoints", () => {
  const source: SourceDocument = {
    entities: {
      a: { components: {} },
      b: { parent: "a", components: {} },
      c: { parent: "b", components: {} },
    },
  };
  const resolved = doc([
    ["a", null],
    ["b", "a"],
    ["c", "b"],
  ]);
  const collapsedTree = toggleSubtreeFolds(resolved, new Map(), "a", true);
  const rowsCollapsed = entityRows(
    source,
    resolved,
    () => true,
    (id) => collapsedTree.get(id) ?? false,
  );
  expect(rowsCollapsed.map((r) => r.id)).toEqual(["a"]);
  // Collapsed endpoint resolves `c` cleanly up to visible ancestor `a`.
  expect(visibleRowIdFor(rowsCollapsed, resolved, "c")).toBe("a");

  const allOpen = setAllFolds(resolved, false);
  const rowsOpen = entityRows(
    source,
    resolved,
    () => true,
    (id) => allOpen.get(id) ?? false,
  );
  expect(rowsOpen.map((r) => r.id)).toEqual(["a", "b", "c"]);
});

test("pruneEntityViewFlags restores prevHidden when solo target is deleted, and lifecycle cleans up across unmounted scene switches", () => {
  const fileA = "scenes/a.scene";
  const fileB = "scenes/b.scene";
  const docA = doc([
    ["hero", null],
    ["enemy", null],
    ["prop", null],
  ]);
  const docB = doc([["other", null]]);

  // Manual hidden `enemy`, solo `hero` (which hides `enemy` and `prop`).
  setEntityHidden(fileA, ["enemy"], true);
  soloEntityVisibility(fileA, docA, "hero");
  expect(isEntityHidden(fileA, docA, "prop")).toBe(true);

  // Deleting `hero` ends solo and restores surviving `prevHidden` (`enemy`), unhiding `prop`.
  const withoutHero = doc([
    ["enemy", null],
    ["prop", null],
  ]);
  pruneEntityViewFlags(fileA, withoutHero);
  expect(isEntityHidden(fileA, withoutHero, "prop")).toBe(false);
  expect(isEntityHidden(fileA, withoutHero, "enemy")).toBe(true);

  // Prefab root visibility/eligibility checks propagate through instances without duplicated logic.
  const prefabDoc = doc(
    [
      ["slime/body", null],
      ["slime/body/hand", null],
    ],
    [["slime", "slime/body"]],
  );
  toggleEntityHidden(fileA, "slime/body");
  expect(isViewportVisible(fileA, prefabDoc, "slime/body/hand")).toBe(false);
  expect(isViewportEditable(fileA, prefabDoc, "slime/body/hand")).toBe(false);

  // bindDocumentViewFlagsLifecycle clears Scene A flags on Scene A -> Scene B -> Scene A without UI mount.
  const uiSubs = new Set<() => void>();
  const connSubs = new Set<() => void>();
  let activeFile: string | null = fileA;
  const docsMap = new Map<string, SourceDocument>([
    [fileA, { entities: {} }],
    [fileB, { entities: {} }],
  ]);
  const fakeEditor = {
    registry: new ComponentRegistry({ names: { layer: ["world"] } }),
    ui: {
      get state() {
        return { file: activeFile };
      },
      subscribe(fn: () => void) {
        uiSubs.add(fn);
        return () => uiSubs.delete(fn);
      },
    },
    connection: {
      get state() {
        return { documents: docsMap };
      },
      subscribe(fn: () => void) {
        connSubs.add(fn);
        return () => connSubs.delete(fn);
      },
    },
    sourceDocument(f: string) {
      return f === fileA ? prefabDoc : docB;
    },
  };
  const stop = bindDocumentViewFlagsLifecycle(fakeEditor);
  setEntityLocked(fileA, ["slime/body"], true);
  expect(isEntityLocked(fileA, prefabDoc, "slime/body")).toBe(true);

  activeFile = fileB;
  for (const fn of uiSubs) fn();
  activeFile = fileA;
  for (const fn of uiSubs) fn();
  expect(isEntityHidden(fileA, prefabDoc, "slime/body")).toBe(false);
  expect(isEntityLocked(fileA, prefabDoc, "slime/body")).toBe(false);
  stop();
  resetAllEntityViewFlags();
});

test("bindDocumentViewFlagsLifecycle prunes docs with validation diagnostics via sourceDocument, guards DocumentError, and releases on Scope close", async () => {
  const fileA = "scenes/diag.scene";
  const fileB = "scenes/other.scene";
  const docWithHero = doc([
    ["hero", null],
    ["enemy", null],
  ]);
  const docWithDiagnostics: ResolvedDocument = {
    ...doc([["enemy", null]]),
    diagnostics: [
      {
        file: fileA,
        path: "/entities/enemy",
        code: "dangling-parent",
        message: "missing ref",
        severity: "error",
      },
    ],
  };

  let currentDoc: ResolvedDocument = docWithHero;
  let activeFile: string | null = fileA;
  let mode: "ok" | "doc-error" | "unexpected" = "ok";
  const docsMap = new Map<string, SourceDocument>([
    [fileA, { entities: {} }],
    [fileB, { entities: {} }],
  ]);
  const uiSubs = new Set<() => void>();
  const connSubs = new Set<() => void>();
  const registeredActions: (() => void)[] = [];
  const fakeEditor = {
    registry: new ComponentRegistry({ names: { layer: ["world"] } }),
    ui: {
      get state() {
        return { file: activeFile, selection: [] };
      },
      subscribe(fn: () => void) {
        uiSubs.add(fn);
        return () => uiSubs.delete(fn);
      },
    },
    connection: {
      get state() {
        return { documents: docsMap };
      },
      subscribe(fn: () => void) {
        connSubs.add(fn);
        return () => connSubs.delete(fn);
      },
    },
    sourceDocument() {
      if (mode === "doc-error") {
        throw new DocumentError({ issues: [{ file: fileA, path: "", message: "bad" }] });
      }
      if (mode === "unexpected") {
        throw new TypeError("unexpected source failure");
      }
      return currentDoc;
    },
    action: () =>
      Effect.acquireRelease(
        Effect.sync(() => {}),
        () =>
          Effect.sync(() => {
            registeredActions.push(() => {});
          }),
      ),
  };

  // Document resolving with validation diagnostics still prunes stale entity flags cleanly.
  setEntityHidden(fileA, ["hero"], true);
  currentDoc = docWithDiagnostics;
  const scope = await Effect.runPromise(Scope.make());
  await Effect.runPromise(entityActions(fakeEditor as never).pipe(Scope.provide(scope)));
  expect(isEntityHidden(fileA, docWithHero, "hero")).toBe(false);

  // Recoverable DocumentError is ignored; unexpected errors propagate immediately.
  mode = "doc-error";
  for (const fn of uiSubs) fn();
  mode = "unexpected";
  expect(() => {
    for (const fn of uiSubs) fn();
  }).toThrow(TypeError);

  // Closing the entityActions Effect Scope disposes lifecycle listeners cleanly.
  mode = "ok";
  currentDoc = docWithHero;
  setEntityHidden(fileA, ["hero"], true);
  await Effect.runPromise(Scope.close(scope, Exit.void));
  activeFile = fileB;
  for (const fn of uiSubs) fn();
  // Listener was disposed on Scope close, so stale fileA flags are no longer mutated by post-close events.
  expect(isEntityHidden(fileA, docWithHero, "hero")).toBe(true);
  resetAllEntityViewFlags();
});
