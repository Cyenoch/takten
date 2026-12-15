import { describe, expect, test } from "bun:test";
import { EditSession, copyEntities, planDuplicateIds, type CommandCall } from "@takten/commands";
import { mat2d } from "@takten/math";
import { ComponentRegistry, parseDocument, resolveDocument, type DocumentSet } from "@takten/scene";
import { Inherit2D, Transform2D } from "@takten/transform";

import type { EditorService } from "../editor";
import { UserError } from "../userError";
import { moveGesture } from "./gestures";
import {
  entitiesAt,
  nextBelow,
  offsetClipboardToPoint,
  parseEntityClipboard,
  pasteEntitiesAt,
  selectAt,
  selectGesture,
} from "./select";
import type { Viewport, ViewportPointer } from "./types";

const under = ["moth", "barrel", "crate"];

test("clicks in one place go through what lies there, and start again at the front", () => {
  expect(nextBelow(under, [], false)).toBe("moth");
  expect(nextBelow(under, ["moth"], true)).toBe("barrel");
  expect(nextBelow(under, ["crate"], true)).toBe("moth");
});

test("a click somewhere else means the front, whatever is selected", () => {
  expect(nextBelow(under, ["moth"], false)).toBe("moth");
  expect(nextBelow(under, ["moth", "barrel"], true)).toBe("moth");
  expect(nextBelow([], ["moth"], true)).toBeNull();
});

const FILE = "scenes/level.scene";
const PREFAB = "prefabs/slime.prefab";
const ME = "user:test";
const registry = new ComponentRegistry().register(Transform2D).register(Inherit2D);

function makeSession(extra: Record<string, unknown> = {}) {
  const docs: DocumentSet = new Map(
    Object.entries({
      [PREFAB]: {
        root: "body",
        entities: {
          body: { Transform2D: { x: 10, y: 20 } },
          eye: { parent: "body", Transform2D: { x: 2, y: -3 } },
        },
      },
      [FILE]: {
        entities: {
          hero: { Transform2D: { x: 100, y: 50 } },
          enemy: { Transform2D: { x: 200, y: 150 } },
          child: { parent: "hero", Transform2D: { x: 10, y: 0 } },
          slime: { prefab: "prefabs/slime" },
        },
      },
      ...extra,
    }).map(([file, raw]) => [file, parseDocument(JSON.stringify(raw), file, registry)]),
  );
  return new EditSession({ documents: docs, registry });
}

function makeEditorOverSession(
  session: EditSession,
  file = FILE,
  options: { readonly live?: boolean; readonly failCommit?: boolean } = {},
) {
  let selection: string[] = [];
  const documents = () => session.documents;
  const resolved = () => resolveDocument(documents(), registry, file);
  const editor = {
    registry,
    get document() {
      const source = documents().get(file)!;
      return {
        kind: "ok" as const,
        file,
        source,
        resolved: resolved(),
        live: options.live ?? false,
      };
    },
    sourceDocument(path: string) {
      return resolveDocument(documents(), registry, path);
    },
    ui: {
      get state() {
        return { file, selection };
      },
    },
    connection: {
      get state() {
        return { documents: documents() };
      },
    },
    view: { state: { current: null } },
    select(next: readonly string[]) {
      selection = [...next];
    },
    lockOf: () => null,
    async run(name: string, input: unknown) {
      session.run(name, input as never, ME);
      return true;
    },
    drag(label: string) {
      const tx = session.begin(ME, label);
      const startMark = tx.mark();
      return {
        update(commands: readonly CommandCall[]) {
          tx.bailTo(startMark);
          for (const cmd of commands) tx.run(cmd.name, cmd.input);
        },
        async commit() {
          if (options.failCommit) {
            tx.bail();
            throw new Error("commit refused");
          }
          tx.commit();
        },
        async bail() {
          tx.bail();
        },
      };
    },
    async commit(drag: { commit(): Promise<unknown> }) {
      try {
        await drag.commit();
        return true;
      } catch {
        return false;
      }
    },
    async attempt(work: Promise<unknown>) {
      await work;
      return true;
    },
  };
  return {
    editor: editor as unknown as EditorService,
    state: {
      get selection() {
        return selection;
      },
    },
  };
}

describe("planDuplicateIds & Alt+Drag clone-and-move", () => {
  test("planDuplicateIds matches real entity.duplicate IDs for plain, hierarchy, and prefab entities", () => {
    for (const targets of [["hero"], ["hero", "enemy"], ["slime"]] as const) {
      const session = makeSession();
      const source = session.documents.get(FILE)!;
      const before = resolveDocument(session.documents, registry, FILE);
      const predicted = planDuplicateIds(source, before, targets);

      session.run("entity.duplicate", { file: FILE, entities: targets }, ME);
      const after = resolveDocument(session.documents, registry, FILE);
      const isNew = (id: string) => !before.entities.has(id);
      const createdTop = [...after.entities.values()]
        .filter(({ id, parent }) => isNew(id) && (parent === null || !isNew(parent)))
        .map(({ id }) => id);

      const expectedTargets = targets.map((id) => before.instances.get(id) ?? id);
      expect(expectedTargets.map((id) => predicted.get(id)).sort()).toEqual(createdTop.sort());
    }
  });

  test("Alt+Drag in moveGesture duplicates once, moves clones smoothly in one undo step, and sets copy cursor", async () => {
    const session = makeSession();
    const { editor, state } = makeEditorOverSession(session);
    editor.select(["hero", "enemy"]);

    const viewport: Viewport = {
      editor,
      app: {} as never,
      pixel: 1,
      step: 1,
      snapping: false,
      get selection() {
        return state.selection;
      },
      entity: () => undefined,
      matrix: (id) => {
        const doc = resolveDocument(session.documents, registry, FILE);
        const t = doc.entities.get(id)?.components["Transform2D"] as
          { x?: number; y?: number } | undefined;
        return t ? mat2d.fromTRS(mat2d.identity(), t.x ?? 0, t.y ?? 0, 0, 1, 1) : null;
      },
      corners: () => null,
      pick: () => null,
      isBackground: () => false,
      isHeldAt: () => true,
      box: () => null,
      boxesBeside: () => [],
      snap: (x, y) => ({ x, y }),
      showValues: () => {},
      overlay: null,
    };

    const start: ViewportPointer = {
      x: 100,
      y: 50,
      shift: false,
      alt: true,
      mod: false,
      clicks: 1,
    };
    const gesture = moveGesture(viewport, start);
    expect(gesture).not.toBeNull();
    expect(gesture!.cursor).toBe("copy");

    // Multiple moves during drag still only produce one duplicate command inside the single batch.
    gesture!.move({ ...start, x: 120, y: 65 });
    expect(state.selection).toEqual(["hero-2", "enemy-2"]);
    gesture!.move({ ...start, x: 150, y: 90, alt: false });
    gesture!.end({ ...start, x: 150, y: 90, alt: false });
    await Promise.resolve();

    const after = resolveDocument(session.documents, registry, FILE);
    // Originals remain untouched at initial positions.
    expect(after.entities.get("hero")?.components["Transform2D"]).toEqual({ x: 100, y: 50 });
    expect(after.entities.get("enemy")?.components["Transform2D"]).toEqual({ x: 200, y: 150 });
    // Clones moved by (+50, +40) in the same single undo step.
    expect(after.entities.get("hero-2")?.components["Transform2D"]).toEqual({ x: 150, y: 90 });
    expect(after.entities.get("enemy-2")?.components["Transform2D"]).toEqual({ x: 250, y: 190 });
    expect(session.history).toHaveLength(1);

    // One undo removes both the move and the clones atomically.
    session.undo(ME);
    const undone = resolveDocument(session.documents, registry, FILE);
    expect(undone.entities.has("hero-2")).toBe(false);
    expect(undone.entities.has("enemy-2")).toBe(false);
  });

  test("cancelling Alt+Drag restores selection without creating clones, and Alt+Click without drag does not clone", async () => {
    const session = makeSession();
    const { editor, state } = makeEditorOverSession(session);
    editor.select(["hero"]);

    const viewport: Viewport = {
      editor,
      app: {} as never,
      pixel: 1,
      step: 1,
      snapping: false,
      get selection() {
        return state.selection;
      },
      entity: () => undefined,
      matrix: (id) => {
        const doc = resolveDocument(session.documents, registry, FILE);
        const t = doc.entities.get(id)?.components["Transform2D"] as
          { x?: number; y?: number } | undefined;
        return t ? mat2d.fromTRS(mat2d.identity(), t.x ?? 0, t.y ?? 0, 0, 1, 1) : null;
      },
      corners: () => null,
      pick: () => "hero",
      isBackground: () => false,
      isHeldAt: () => true,
      box: () => null,
      boxesBeside: () => [],
      snap: (x, y) => ({ x, y }),
      showValues: () => {},
      overlay: null,
    };

    const dragStart: ViewportPointer = {
      x: 100,
      y: 50,
      shift: false,
      alt: true,
      mod: false,
      clicks: 1,
    };
    const g1 = moveGesture(viewport, dragStart)!;
    g1.move({ x: 130, y: 80, shift: false, alt: true, mod: false, clicks: 1 });
    expect(state.selection).toEqual(["hero-2"]);
    g1.cancel();
    await Promise.resolve();
    expect(state.selection).toEqual(["hero"]);
    expect(session.history).toHaveLength(0);

    // Alt+Click within CLICK_RANGE in selectGesture must only select, never duplicate.
    const fakeEditView = {
      ...viewport,
      shapes: {
        pickAll: () => ["hero"],
        isBackground: () => false,
        markerAt: () => null,
        isOnOutline: () => false,
        within: () => [],
      },
      onCanvas: (p: { x: number; y: number }) => p,
      lastClick: null,
      choice: { set: () => {} },
    };
    const sg = selectGesture(fakeEditView as never, {
      x: 100,
      y: 50,
      shift: false,
      alt: true,
      mod: false,
      clicks: 1,
    });
    sg.move({ x: 101, y: 50, shift: false, alt: true, mod: false, clicks: 1 });
    sg.end({ x: 101, y: 50, shift: false, alt: true, mod: false, clicks: 1 });
    expect(session.history).toHaveLength(0);
    expect(state.selection).toEqual(["hero"]);
  });

  test("Alt+Drag duplicates prefab instances and supports move-axis mode", async () => {
    const session = makeSession();
    const { editor, state } = makeEditorOverSession(session);
    editor.select(["slime/body"]);

    const viewport: Viewport = {
      editor,
      app: {} as never,
      pixel: 1,
      step: 1,
      snapping: false,
      get selection() {
        return state.selection;
      },
      entity: () => undefined,
      matrix: (id) => {
        const doc = resolveDocument(session.documents, registry, FILE);
        const t = doc.entities.get(id)?.components["Transform2D"] as
          { x?: number; y?: number } | undefined;
        return t ? mat2d.fromTRS(mat2d.identity(), t.x ?? 0, t.y ?? 0, 0, 1, 1) : null;
      },
      corners: () => null,
      pick: () => null,
      isBackground: () => false,
      isHeldAt: () => true,
      box: () => null,
      boxesBeside: () => [],
      snap: (x, y) => ({ x, y }),
      showValues: () => {},
      overlay: null,
    };

    const start: ViewportPointer = {
      x: 10,
      y: 20,
      shift: false,
      alt: true,
      mod: false,
      clicks: 1,
    };
    const gesture = moveGesture(viewport, start, "x")!;
    gesture.move({ ...start, x: 60, y: 80 });
    expect(state.selection).toEqual(["slime-2/body"]);
    gesture.end({ ...start, x: 60, y: 80 });
    await Promise.resolve();

    const after = resolveDocument(session.documents, registry, FILE);
    expect(after.entities.get("slime/body")?.components["Transform2D"]).toEqual({ x: 10, y: 20 });
    // Axis-locked ("x") Alt+Drag clones slime-2 and moves only along X (+50, +0).
    expect(after.entities.get("slime-2/body")?.components["Transform2D"]).toEqual({ x: 60, y: 20 });
    expect(after.entities.has("slime-2/eye")).toBe(true);
  });

  test("Alt+Drag restores original selection if commit() returns false", async () => {
    const session = makeSession();
    const { editor, state } = makeEditorOverSession(session, FILE, { failCommit: true });
    editor.select(["hero"]);

    const viewport: Viewport = {
      editor,
      app: {} as never,
      pixel: 1,
      step: 1,
      snapping: false,
      get selection() {
        return state.selection;
      },
      entity: () => undefined,
      matrix: (id) => {
        const doc = resolveDocument(session.documents, registry, FILE);
        const t = doc.entities.get(id)?.components["Transform2D"] as
          { x?: number; y?: number } | undefined;
        return t ? mat2d.fromTRS(mat2d.identity(), t.x ?? 0, t.y ?? 0, 0, 1, 1) : null;
      },
      corners: () => null,
      pick: () => null,
      isBackground: () => false,
      isHeldAt: () => true,
      box: () => null,
      boxesBeside: () => [],
      snap: (x, y) => ({ x, y }),
      showValues: () => {},
      overlay: null,
    };

    const start: ViewportPointer = {
      x: 100,
      y: 50,
      shift: false,
      alt: true,
      mod: false,
      clicks: 1,
    };
    const gesture = moveGesture(viewport, start)!;
    gesture.move({ ...start, x: 140, y: 90 });
    expect(state.selection).toEqual(["hero-2"]);
    gesture.end({ ...start, x: 140, y: 90 });
    await new Promise((r) => setTimeout(r, 0));

    expect(state.selection).toEqual(["hero"]);
    expect(session.history).toHaveLength(0);
  });
});

describe("pasteEntitiesAt world-point offset", () => {
  test("parses clipboard and pastes single, multi-entity centroid, and prefab instances at exact target world coordinates", async () => {
    const session = makeSession();
    const { editor, state } = makeEditorOverSession(session);

    const singleClip = parseEntityClipboard(
      JSON.stringify(copyEntities(session.documents, registry, FILE, ["hero"])),
    );
    await pasteEntitiesAt(editor, singleClip, { at: { x: 480, y: 320 } });
    const afterSingle = resolveDocument(session.documents, registry, FILE);
    expect(afterSingle.entities.get("hero-2")?.components["Transform2D"]).toEqual({
      x: 480,
      y: 320,
    });
    expect(state.selection).toEqual(["hero-2"]);

    // Multi-selection centroid: hero (100,50) + enemy (200,150) -> centroid (150,100).
    // Pasting at (350, 300) shifts both by (+200, +200).
    const multiClip = copyEntities(session.documents, registry, FILE, ["hero", "enemy"]);
    await pasteEntitiesAt(editor, multiClip, { at: { x: 350, y: 300 } });
    const afterMulti = resolveDocument(session.documents, registry, FILE);
    expect(afterMulti.entities.get("hero-3")?.components["Transform2D"]).toEqual({
      x: 300,
      y: 250,
    });
    expect(afterMulti.entities.get("enemy-2")?.components["Transform2D"]).toEqual({
      x: 400,
      y: 350,
    });

    // Prefab instance pasted at (512, 256) shifts its root override Transform2D to (512, 256).
    const prefabClip = copyEntities(session.documents, registry, FILE, ["slime"]);
    const shiftedPrefab = offsetClipboardToPoint(editor, prefabClip, { x: 512, y: 256 });
    expect(shiftedPrefab.entities[0]?.source["overrides"]).toEqual({
      body: { Transform2D: { x: 512, y: 256 } },
    });
    await pasteEntitiesAt(editor, prefabClip, { at: { x: 512, y: 256 } });
    const afterPrefab = resolveDocument(session.documents, registry, FILE);
    expect(afterPrefab.entities.get("slime-2/body")?.components["Transform2D"]).toEqual({
      x: 512,
      y: 256,
    });
  });

  test("parseEntityClipboard throws UserError on malformed entity entries and pasteEntitiesAt is a no-op while live", async () => {
    for (const raw of [
      "not json",
      JSON.stringify({ file: FILE, entities: [{}] }),
      JSON.stringify({ file: FILE, entities: [null] }),
      JSON.stringify({ file: FILE, entities: [{ id: "hero", source: [] }] }),
      JSON.stringify({ file: FILE, entities: [{ id: "hero", source: {}, parent: 42 }] }),
    ]) {
      expect(() => parseEntityClipboard(raw)).toThrow(UserError);
    }

    const session = makeSession();
    const { editor } = makeEditorOverSession(session, FILE, { live: true });
    const clip = copyEntities(session.documents, registry, FILE, ["hero"]);
    await pasteEntitiesAt(editor, clip, { at: { x: 400, y: 400 } });
    expect(session.history).toHaveLength(0);
    expect(resolveDocument(session.documents, registry, FILE).entities.has("hero-2")).toBe(false);
  });
});

describe("entitiesAt draw-order picking", () => {
  test("selects foreground TileLayer (background hit) before bg-layer backdrop underneath", () => {
    const session = makeSession({
      "scenes/layered.scene": {
        entities: {
          backdrop: { Transform2D: { x: 0, y: 0 } },
          "floor-rock": { Transform2D: { x: 0, y: 0 } },
        },
      },
    });
    const { editor, state } = makeEditorOverSession(session, "scenes/layered.scene");
    const shapes = {
      pickAll: () => ["floor-rock", "backdrop"],
      isBackground: (id: string) => id === "floor-rock",
      markerAt: () => null,
      isOnOutline: () => false,
      within: () => [],
    };
    const at = entitiesAt({ editor, shapes: shapes as never }, { x: 16, y: 16 });
    expect(at.under).toEqual(["floor-rock", "backdrop"]);

    selectAt(
      { editor, shapes: shapes as never },
      { x: 16, y: 16, add: false, clicks: 1, isSamePlace: false },
      state.selection,
    );
    expect(state.selection).toEqual(["floor-rock"]);

    selectAt(
      { editor, shapes: shapes as never },
      { x: 16, y: 16, add: false, clicks: 1, isSamePlace: true },
      state.selection,
    );
    expect(state.selection).toEqual(["backdrop"]);
  });
});
