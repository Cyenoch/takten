import { EditSession, parseData, projectCommands, type DataRoot } from "@takten/commands";
import { ComponentRegistry, parseDocument, type SourceDocument } from "@takten/scene";
import type { TilemapDef, TileSetDef } from "@takten/tilemap";
import {
  authoring as tilemapAuthoring,
  tilemapCommands,
  tilemapKind,
  tilesetKind,
} from "@takten/tilemap/authoring";
import { authoring as transform } from "@takten/transform/authoring";
import { FormApi } from "@tanstack/react-form";
import { expect, test } from "bun:test";

import type { EditorService } from "../../client/editor";
import { t } from "../../client/messages";
import { issueText } from "../../ui/formValidation";
import {
  createLayerSchema,
  createTilemapDrafts,
  createTilesetSchema,
  DraftSlot,
  submitLayerCreate,
  submitMapCreate,
  submitTilesetCreate,
  type LayerDraft,
  type TilesetDraft,
} from "./createModel";

const COUNTRY = "scenes/country.scene";
const CRYPT = "scenes/crypt.scene";
const COUNTRY_MAP = "assets/country.tilemap.json";
const COUNTRY_SET = "assets/country.tileset.json";

const TILESET: TileSetDef = {
  grid: { shape: "square", width: 16, height: 16 },
  sources: { 1: { texture: "country.png", columns: 4, rows: 4 } },
};

/** Real `EditSession` behind a delayed FIFO editor stub so overlapping submits race like over WebSocket. */
function makeSessionEditor(
  options: {
    readonly openScene?: string;
    readonly selection?: readonly string[];
  } = {},
) {
  const registry = new ComponentRegistry({
    names: { layer: ["ground", "actors"], physics: ["wall"] },
  }).use(transform, tilemapAuthoring);
  const documents = new Map<string, SourceDocument>([
    [
      COUNTRY,
      parseDocument(
        JSON.stringify({
          entities: {
            ground: { TileLayer: { map: "country.tilemap.json" }, Transform2D: {} },
          },
        }),
        COUNTRY,
        registry,
      ),
    ],
    [
      CRYPT,
      parseDocument(
        JSON.stringify({
          entities: {
            ground: { TileLayer: { map: "crypt.tilemap.json" }, Transform2D: {} },
          },
        }),
        CRYPT,
        registry,
      ),
    ],
  ]);
  const data = new Map<string, DataRoot>([
    [
      COUNTRY_MAP,
      parseData(
        tilemapKind,
        JSON.stringify({ layers: [{ name: "ground", tileset: "country.tileset.json" }] }),
        COUNTRY_MAP,
      ),
    ],
    [COUNTRY_SET, parseData(tilesetKind, JSON.stringify(TILESET), COUNTRY_SET)],
  ]);
  const kinds = [tilemapKind, tilesetKind];
  const session = new EditSession({
    registry,
    documents,
    data,
    kinds,
    commands: projectCommands({ registry, dataKinds: kinds, commands: tilemapCommands }),
    assetsDir: "assets",
  });

  let openFile: string | null = options.openScene ?? COUNTRY;
  let selection: readonly string[] = options.selection ?? [];
  const errors: unknown[] = [];
  const opened: string[] = [];
  const selectedHistory: (readonly string[])[] = [];
  const gates: (() => void)[] = [];
  let tail: Promise<void> = Promise.resolve();

  const editor = {
    get connection() {
      return { state: { documents: session.documents, data: session.data } };
    },
    get ui() {
      return { state: { file: openFile, selection } };
    },
    get document() {
      if (openFile === null || !session.documents.has(openFile)) return { kind: "none" as const };
      return {
        kind: "ok" as const,
        file: openFile,
        live: false,
        resolved: session.resolve(openFile),
      };
    },
    get selected() {
      if (openFile === null || !session.documents.has(openFile)) return [];
      const resolved = session.resolve(openFile);
      return selection.flatMap((id) => resolved.entities.get(id) ?? []);
    },
    sourceDocument: (file: string) => session.resolve(file),
    assetFileOf: (path: string) => `assets/${path}`,
    assetUrl: (path: string) => `/assets/${path}`,
    open: (file: string) => {
      opened.push(file);
      if (session.documents.has(file)) {
        openFile = file;
        selection = [];
      }
    },
    select: (ids: readonly string[]) => {
      selection = [...ids];
      selectedHistory.push(selection);
    },
    report: (error: unknown) => {
      errors.push(error);
    },
    run: (name: string, input: unknown): Promise<boolean> => {
      const prev = tail;
      const done = Promise.withResolvers<boolean>();
      tail = done.promise.then(
        () => {},
        () => {},
      );
      void (async () => {
        await prev;
        await new Promise<void>((resolve) => {
          gates.push(resolve);
        });
        try {
          session.run(name, input, "user:a");
          done.resolve(true);
        } catch (error) {
          errors.push(error);
          done.resolve(false);
        }
      })();
      return done.promise;
    },
  } as unknown as EditorService;

  const releaseAll = async () => {
    while (gates.length > 0) {
      gates.shift()?.();
      await Bun.sleep(10);
    }
  };

  return {
    editor,
    session,
    errors,
    opened,
    selectedHistory,
    gates,
    setOpenScene: (file: string | null) => {
      openFile = file;
      selection = [];
    },
    releaseAll,
  };
}

test("tilemap create schemas validate live changes and enable submit as soon as a valid name is typed", async () => {
  const existing = new Set(["maps/tiles.tileset.json", "maps/map.tilemap.json"]);
  const tilesetForm = new FormApi({
    defaultValues: { name: "maps/tiles", texture: "sprites/floor.png", width: 16, height: 16 },
    validators: { onChange: createTilesetSchema((path) => existing.has(path)) },
    onSubmit: () => {},
  });
  tilesetForm.mount();

  tilesetForm.setFieldValue("name", "maps/tiles");
  await tilesetForm.validateAllFields("change");
  expect(tilesetForm.state.canSubmit).toBe(false);
  expect(issueText(tilesetForm.state.fieldMeta.name?.errors ?? [])).toBe(t.tilemap.fileExists);

  tilesetForm.setFieldValue("name", "maps/cavern");
  await tilesetForm.validateAllFields("change");
  expect(tilesetForm.state.canSubmit).toBe(true);
  expect(issueText(tilesetForm.state.fieldMeta.name?.errors ?? [])).toBeNull();

  const layerForm = new FormApi({
    defaultValues: { name: "ground", tileset: "maps/tiles.tileset.json" },
    validators: {
      onChange: createLayerSchema({
        hasLayer: (name) => name === "ground",
        hasFile: (path) => existing.has(path),
      }),
    },
    onSubmit: () => {},
  });
  layerForm.mount();
  layerForm.setFieldValue("name", "ground");
  await layerForm.validateAllFields("change");
  expect(layerForm.state.canSubmit).toBe(false);
  expect(issueText(layerForm.state.fieldMeta.name?.errors ?? [])).toBe(t.tilemap.nameTaken);

  layerForm.setFieldValue("name", "foreground");
  await layerForm.validateAllFields("change");
  expect(layerForm.state.canSubmit).toBe(true);
});

test("Finding 1: queued map and layer creates stay in the scene captured at submit after switching scenes", async () => {
  const stub = makeSessionEditor({ openScene: COUNTRY, selection: ["ground"] });
  const mapSlot = new DraftSlot<LayerDraft>();
  const mapLeaseA = mapSlot.open({
    name: "maps/first",
    tileset: "country.tileset.json",
  });

  // Submit two maps in Country while holding the first write.
  const mapA = submitMapCreate(stub.editor, mapLeaseA, null, {
    name: "maps/first",
    tileset: "country.tileset.json",
  });
  await Bun.sleep(10);
  expect(stub.gates).toHaveLength(1);

  mapLeaseA.release();
  const mapLeaseB = mapSlot.open({ name: "maps/second", tileset: "country.tileset.json" });
  const mapB = submitMapCreate(stub.editor, mapLeaseB, null, {
    name: "maps/second",
    tileset: "country.tileset.json",
  });

  // Switch to Crypt before releasing any write!
  stub.setOpenScene(CRYPT);
  await stub.releaseAll();
  await Promise.all([mapA, mapB]);

  expect(stub.errors).toEqual([]);
  expect(stub.session.data.has("assets/maps/first.tilemap.json")).toBe(true);
  expect(stub.session.data.has("assets/maps/second.tilemap.json")).toBe(true);
  expect(stub.session.resolve(COUNTRY).entities.get("ground-2")?.components.TileLayer?.map).toBe(
    "maps/first.tilemap.json",
  );
  expect(stub.session.resolve(COUNTRY).entities.get("ground-3")?.components.TileLayer?.map).toBe(
    "maps/second.tilemap.json",
  );
  // Crypt stays completely untouched and its selection is not hijacked.
  expect([...stub.session.resolve(CRYPT).entities.keys()]).toEqual(["ground"]);
  expect(stub.selectedHistory).toEqual([]);

  // Now repeat for two overlapping layer creates in Country, switching to Crypt before release.
  stub.setOpenScene(COUNTRY);
  const target = { file: COUNTRY_MAP, path: "country.tilemap.json", entity: "ground" };
  const layerSlot = new DraftSlot<LayerDraft>();
  const layerLeaseA = layerSlot.open({ name: "decor", tileset: "country.tileset.json" });

  const layerA = submitLayerCreate(stub.editor, layerLeaseA, target, {
    name: "decor",
    tileset: "country.tileset.json",
  });
  await Bun.sleep(10);
  layerLeaseA.release();
  const layerLeaseB = layerSlot.open({ name: "ceiling", tileset: "country.tileset.json" });
  const layerB = submitLayerCreate(stub.editor, layerLeaseB, target, {
    name: "ceiling",
    tileset: "country.tileset.json",
  });

  stub.setOpenScene(CRYPT);
  await stub.releaseAll();
  await Promise.all([layerA, layerB]);

  expect(stub.errors).toEqual([]);
  const map = stub.session.data.get(COUNTRY_MAP) as unknown as TilemapDef;
  expect(map.layers.map((layer) => layer.name)).toEqual(["ground", "decor", "ceiling"]);
  expect(stub.session.resolve(COUNTRY).entities.get("decor")?.components.TileLayer?.index).toBe(1);
  expect(stub.session.resolve(COUNTRY).entities.get("ceiling")?.components.TileLayer?.index).toBe(
    2,
  );
  expect([...stub.session.resolve(CRYPT).entities.keys()]).toEqual(["ground"]);
  expect(stub.selectedHistory).toEqual([]);
});

test("Finding 1: queued create fails explicitly naming the target scene if that scene disappears before execution", async () => {
  const stub = makeSessionEditor({ openScene: COUNTRY });
  const slot = new DraftSlot<LayerDraft>();
  const lease = slot.open({ name: "maps/orphan", tileset: "country.tileset.json" });

  const pending = submitMapCreate(stub.editor, lease, null, {
    name: "maps/orphan",
    tileset: "country.tileset.json",
  });
  await Bun.sleep(10);

  // Remove Country before the queued command executes.
  stub.session.run("document.write", { file: COUNTRY, document: null }, "user:other");
  await stub.releaseAll();
  await pending;

  expect(stub.errors).toHaveLength(1);
  expect(String(stub.errors[0])).toContain(COUNTRY);
  expect(stub.session.data.has("assets/maps/orphan.tilemap.json")).toBe(false);
});

test("Finding 3: closing and reopening a draft during exit animation prevents a late write from closing or hijacking it", async () => {
  const stub = makeSessionEditor({ openScene: COUNTRY, selection: ["ground"] });
  const target = { file: COUNTRY_MAP, path: "country.tilemap.json", entity: "ground" };
  const slot = new DraftSlot<LayerDraft>();
  const firstLease = slot.open({ name: "decor", tileset: "country.tileset.json" });

  const pending = submitLayerCreate(stub.editor, firstLease, target, {
    name: "decor",
    tileset: "country.tileset.json",
  });
  await Bun.sleep(10);

  // Close and immediately reopen (as happens on two quick trigger clicks within the exit transition).
  firstLease.release();
  slot.open({ name: "layer", tileset: "country.tileset.json" });
  const reopened = slot.current;

  await stub.releaseAll();
  await pending;

  expect(stub.errors).toEqual([]);
  // The reopened draft stays open and untouched, and selection is not hijacked.
  expect(slot.current).toBe(reopened);
  expect(stub.selectedHistory).toEqual([]);

  // Same for tileset creation: reopening during exit animation prevents closing or opening the old tileset.
  const tilesetSlot = new DraftSlot<TilesetDraft>();
  const firstTilesetLease = tilesetSlot.open({
    name: "maps/tiles-a",
    texture: "country.png",
    width: 16,
    height: 16,
  });
  let closed = 0;
  const pendingTileset = submitTilesetCreate(
    stub.editor,
    firstTilesetLease,
    { name: "maps/tiles-a", texture: "country.png", width: 16, height: 16 },
    async () => ({ width: 64, height: 64 }),
    () => closed++,
  );
  await Bun.sleep(10);

  firstTilesetLease.release();
  tilesetSlot.open({
    name: "maps/tiles",
    texture: "",
    width: 16,
    height: 16,
  });
  const reopenedTileset = tilesetSlot.current;

  await stub.releaseAll();
  await pendingTileset;

  expect(stub.errors).toEqual([]);
  expect(stub.session.data.has("assets/maps/tiles-a.tileset.json")).toBe(true);
  expect(tilesetSlot.current).toBe(reopenedTileset);
  expect(closed).toBe(0);
  expect(stub.opened).toEqual([]);
});

test("original races: duplicate destinations are ignored, edits keep the form open, and failed first write does not block later writes", async () => {
  const stub = makeSessionEditor({ openScene: COUNTRY, selection: ["ground"] });
  const target = { file: COUNTRY_MAP, path: "country.tilemap.json", entity: "ground" };
  const slot = new DraftSlot<LayerDraft>();
  const lease = slot.open({ name: "decor", tileset: "country.tileset.json" });

  const first = submitLayerCreate(stub.editor, lease, target, {
    name: "decor",
    tileset: "country.tileset.json",
  });
  await Bun.sleep(10);

  // Duplicate submit for the same pending destination is ignored without invalidating the active draft.
  const dup = submitLayerCreate(stub.editor, lease, target, {
    name: "decor",
    tileset: "country.tileset.json",
  });
  await dup;

  await stub.releaseAll();
  await first;

  // Original draft closed cleanly and selected the created entity.
  expect(slot.current).toBeNull();
  expect(stub.selectedHistory).toEqual([["decor"]]);

  // Failed first write (duplicate layer "decor") followed by valid queued write ("ceiling") both settle cleanly.
  const nextLease = slot.open({ name: "decor", tileset: "country.tileset.json" });
  const failed = submitLayerCreate(stub.editor, nextLease, target, {
    name: "decor",
    tileset: "country.tileset.json",
  });
  await Bun.sleep(10);
  nextLease.set({ name: "ceiling", tileset: "country.tileset.json" });
  const second = submitLayerCreate(stub.editor, nextLease, target, {
    name: "ceiling",
    tileset: "country.tileset.json",
  });

  await stub.releaseAll();
  await Promise.all([failed, second]);

  expect(stub.errors).toHaveLength(1);
  const map = stub.session.data.get(COUNTRY_MAP) as unknown as TilemapDef;
  expect(map.layers.map((layer) => layer.name)).toEqual(["ground", "decor", "ceiling"]);
  expect(slot.current).toBeNull();
  expect(stub.selectedHistory).toEqual([["decor"], ["ceiling"]]);

  // Undo/redo order matches commit order.
  stub.session.undo("user:a");
  expect(
    (stub.session.data.get(COUNTRY_MAP) as unknown as TilemapDef).layers.map((l) => l.name),
  ).toEqual(["ground", "decor"]);
  stub.session.undo("user:a");
  expect(
    (stub.session.data.get(COUNTRY_MAP) as unknown as TilemapDef).layers.map((l) => l.name),
  ).toEqual(["ground"]);
  stub.session.redo("user:a");
  stub.session.redo("user:a");
  expect(
    (stub.session.data.get(COUNTRY_MAP) as unknown as TilemapDef).layers.map((l) => l.name),
  ).toEqual(["ground", "decor", "ceiling"]);
});

test("unmounting a create form without opening a replacement releases its scoped draft so late completion does not jump or select", async () => {
  const stub = makeSessionEditor({ openScene: COUNTRY, selection: ["ground"] });
  const drafts = createTilemapDrafts();

  // Standalone tileset form unmounts (e.g. Assets -> Entities tab switch) while write is pending; no new form opens.
  let closedTileset = 0;
  const tilesetLease = drafts.tileset.open({
    name: "maps/unmounted",
    texture: "country.png",
    width: 16,
    height: 16,
  });
  const pendingTileset = submitTilesetCreate(
    stub.editor,
    tilesetLease,
    { name: "maps/unmounted", texture: "country.png", width: 16, height: 16 },
    async () => ({ width: 64, height: 64 }),
    () => closedTileset++,
  );
  await Bun.sleep(10);

  tilesetLease.release();
  expect(drafts.tileset.current).toBeNull();

  await stub.releaseAll();
  await pendingTileset;

  expect(stub.errors).toEqual([]);
  expect(stub.session.data.has("assets/maps/unmounted.tileset.json")).toBe(true);
  expect(stub.opened).toEqual([]);
  expect(closedTileset).toBe(0);

  // Same for map and layer forms unmounted while pending without opening replacements.
  let closedMap = 0;
  const mapLease = drafts.map.open({ name: "maps/unmounted-map", tileset: "country.tileset.json" });
  const pendingMap = submitMapCreate(
    stub.editor,
    mapLease,
    null,
    { name: "maps/unmounted-map", tileset: "country.tileset.json" },
    () => closedMap++,
  );
  await Bun.sleep(10);
  mapLease.release();
  await stub.releaseAll();
  await pendingMap;

  expect(stub.session.data.has("assets/maps/unmounted-map.tilemap.json")).toBe(true);
  expect(closedMap).toBe(0);
  expect(stub.selectedHistory).toEqual([]);

  let closedLayer = 0;
  const target = { file: COUNTRY_MAP, path: "country.tilemap.json", entity: "ground" };
  const layerLease = drafts.layer.open({
    name: "unmounted-layer",
    tileset: "country.tileset.json",
  });
  const pendingLayer = submitLayerCreate(
    stub.editor,
    layerLease,
    target,
    { name: "unmounted-layer", tileset: "country.tileset.json" },
    () => closedLayer++,
  );
  await Bun.sleep(10);
  layerLease.release();
  await stub.releaseAll();
  await pendingLayer;

  expect(closedLayer).toBe(0);
  expect(stub.selectedHistory).toEqual([]);
});

test("plugin-owned drafts survive panel unmount/remount so late tileset, map, or layer creates cannot dismiss a replacement form", async () => {
  const stub = makeSessionEditor({ openScene: COUNTRY, selection: ["ground"] });
  const drafts = createTilemapDrafts();

  // 1. Tileset: submit in first mount -> unmount (switch to Console) -> remount (back to Tiles) -> open replacement draft.
  let closedFirstTileset = 0;
  let closedReplacementTileset = 0;
  const firstTilesetLease = drafts.tileset.open({
    name: "maps/first",
    texture: "country.png",
    width: 16,
    height: 16,
  });
  const firstTileset = submitTilesetCreate(
    stub.editor,
    firstTilesetLease,
    { name: "maps/first", texture: "country.png", width: 16, height: 16 },
    async () => ({ width: 64, height: 64 }),
    () => closedFirstTileset++,
  );
  await Bun.sleep(10);
  firstTilesetLease.release();

  // Remounted TilesetForm opens a new lease on the same plugin-owned slot.
  const replacementTilesetLease = drafts.tileset.open({
    name: "maps/second",
    texture: "country.png",
    width: 16,
    height: 16,
  });
  const replacementTileset = drafts.tileset.current;

  await stub.releaseAll();
  await firstTileset;

  expect(stub.errors).toEqual([]);
  expect(stub.session.data.has("assets/maps/first.tileset.json")).toBe(true);
  // First write must NOT open the first tileset or close the replacement draft.
  expect(stub.opened).toEqual([]);
  expect(closedFirstTileset).toBe(0);
  expect(drafts.tileset.current).toBe(replacementTileset);

  // Submitting the replacement draft still succeeds, opens the second tileset, and closes the replacement form.
  const secondTileset = submitTilesetCreate(
    stub.editor,
    replacementTilesetLease,
    { name: "maps/second", texture: "country.png", width: 16, height: 16 },
    async () => ({ width: 64, height: 64 }),
    () => closedReplacementTileset++,
  );
  await Bun.sleep(10);
  await stub.releaseAll();
  await secondTileset;

  expect(stub.opened).toEqual(["assets/maps/second.tileset.json"]);
  expect(closedReplacementTileset).toBe(1);
  expect(drafts.tileset.current).toBeNull();

  // 2. Map & Layer: same protection across unmount/remount on plugin-owned slots.
  let closedFirstMap = 0;
  const firstMapLease = drafts.map.open({ name: "maps/map-a", tileset: "country.tileset.json" });
  const firstMap = submitMapCreate(
    stub.editor,
    firstMapLease,
    null,
    { name: "maps/map-a", tileset: "country.tileset.json" },
    () => closedFirstMap++,
  );
  await Bun.sleep(10);
  firstMapLease.release();
  drafts.map.open({ name: "maps/map-b", tileset: "country.tileset.json" });
  const replacementMap = drafts.map.current;
  await stub.releaseAll();
  await firstMap;

  expect(stub.session.data.has("assets/maps/map-a.tilemap.json")).toBe(true);
  expect(closedFirstMap).toBe(0);
  expect(drafts.map.current).toBe(replacementMap);
  expect(stub.selectedHistory).toEqual([]);

  let closedFirstLayer = 0;
  const target = { file: COUNTRY_MAP, path: "country.tilemap.json", entity: "ground" };
  const firstLayerLease = drafts.layer.open({ name: "decor", tileset: "country.tileset.json" });
  const firstLayer = submitLayerCreate(
    stub.editor,
    firstLayerLease,
    target,
    { name: "decor", tileset: "country.tileset.json" },
    () => closedFirstLayer++,
  );
  await Bun.sleep(10);
  firstLayerLease.release();
  drafts.layer.open({ name: "ceiling", tileset: "country.tileset.json" });
  const replacementLayer = drafts.layer.current;
  await stub.releaseAll();
  await firstLayer;

  expect(closedFirstLayer).toBe(0);
  expect(drafts.layer.current).toBe(replacementLayer);
  expect(stub.selectedHistory).toEqual([]);
});
