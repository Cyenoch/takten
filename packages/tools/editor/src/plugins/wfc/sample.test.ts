import {
  builtinCommands,
  EditSession,
  parseData,
  projectCommands,
  type Command,
  type DataKind,
  type DataRoot,
} from "@takten/commands";
import type { Rect } from "@takten/math";
import { generateTiles, wfcKind } from "@takten/procgen/authoring";
import type { WfcDef } from "@takten/procgen/tilemap";
import { ComponentRegistry } from "@takten/scene";
import {
  createLayer,
  createTileSet,
  packCell,
  withChanges,
  type CellChange,
  type TileSetDef,
} from "@takten/tilemap";
import {
  authoring as tilemapAuthoring,
  tilemapCommands,
  tilemapKind,
  tilesetKind,
} from "@takten/tilemap/authoring";
import { authoring as transform } from "@takten/transform/authoring";
import { expect, test } from "bun:test";

import type { EditorService } from "../../client/editor";
import { actionTitle, t } from "../../client/messages";
import { PendingKeys } from "../../client/pending";
import { Store } from "../../client/store";
import { editableProject } from "../../project";
import type { LayerTarget } from "../tilemap/model";
import { wfcActions } from "./actions";
import {
  addSamplesWith,
  createRules,
  editSampleDraft,
  submitSampleWrite,
  wfcCapabilities,
  type SampleDraft,
} from "./sampleModel";

const DEFAULT_REGION: Rect = { x: 0, y: 0, width: 3, height: 3 };

function makeGeneratorStub() {
  const store = new Store<{ readonly sampleDraft: SampleDraft | null }>({ sampleDraft: null });
  const changes: { readonly path: string }[] = [];
  return {
    store,
    changes,
    pendingWrites: new PendingKeys(),
    open(
      name = "country-2",
      region: Rect = DEFAULT_REGION,
      targetRules: string | null = "country.wfc.json",
    ) {
      store.set({ sampleDraft: { name, region: { ...region }, targetRules } });
    },
    cancel() {
      store.set({ sampleDraft: null });
    },
    editSampleName(name: string) {
      const current = store.state.sampleDraft;
      if (!current) return;
      const next = editSampleDraft(current, { name });
      if (next !== current) store.set({ sampleDraft: next });
    },
    editRegion(region: Rect) {
      const current = store.state.sampleDraft;
      if (!current) return;
      const next = editSampleDraft(current, { region });
      if (next !== current) store.set({ sampleDraft: next });
    },
    editTargetRules(targetRules: string | null) {
      const current = store.state.sampleDraft;
      if (!current) return;
      const next = editSampleDraft(current, { targetRules });
      if (next !== current) store.set({ sampleDraft: next });
    },
    beginSampleSubmit(): SampleDraft | null {
      const current = store.state.sampleDraft;
      if (!current) return null;
      const next: SampleDraft = { ...current, region: { ...current.region } };
      store.set({ sampleDraft: next });
      return next;
    },
    finishSampleSubmit(draft: SampleDraft, path: string) {
      if (store.state.sampleDraft !== draft) return;
      store.set({ sampleDraft: null });
      changes.push({ path });
    },
  };
}

function makeWfcTarget(): LayerTarget {
  const tilesetDef: TileSetDef = {
    grid: { shape: "square", width: 16, height: 16 },
    sources: { 1: { texture: "tiles.png", columns: 4, rows: 4 } },
  };
  const tileset = createTileSet(tilesetDef, "assets/tiles.tileset.json", {});
  const changes: CellChange[] = [];
  for (let y = 0; y < 3; y++) {
    for (let x = 0; x < 3; x++) {
      changes.push(
        { x, y, before: 0, after: packCell({ source: 1, column: x, row: 0 }) },
        { x: x + 5, y, before: 0, after: packCell({ source: 1, column: y, row: 1 }) },
      );
    }
  }
  const layer = withChanges(createLayer("ground", "tiles.tileset.json"), changes);
  return {
    entity: "ground",
    path: "country.tilemap.json",
    file: "assets/country.tilemap.json",
    index: 0,
    layer,
    tilesetFile: "assets/tiles.tileset.json",
    tileset,
  };
}

function makeWfcSessionEditor() {
  const existing: WfcDef = {
    tileset: "tiles.tileset.json",
    model: "patterns",
    samples: [{ rows: ["1:0,0 1:0,0 1:0,0", "1:0,0 1:0,0 1:0,0", "1:0,0 1:0,0 1:0,0"] }],
  };
  const registry = new ComponentRegistry();
  const session = new EditSession({
    registry,
    documents: new Map(),
    data: new Map<string, DataRoot>([
      [
        "assets/country.wfc.json",
        parseData(wfcKind, JSON.stringify(existing), "assets/country.wfc.json"),
      ],
    ]),
    kinds: [wfcKind],
    commands: projectCommands({ registry, dataKinds: [wfcKind] }),
    assetsDir: "assets",
  });
  const errors: unknown[] = [];
  const gates: (() => void)[] = [];
  let tail: Promise<void> = Promise.resolve();
  const editor = {
    get connection() {
      return { state: { data: session.data } };
    },
    assetFileOf: (path: string) => `assets/${path}`,
    report: (error: unknown) => errors.push(error),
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
  return { editor, session, errors, gates, releaseAll };
}

test("Finding 2: WFC append completion does not erase a newer edited draft", async () => {
  const generator = makeGeneratorStub();
  const errors: unknown[] = [];
  const editor = { report: (error: unknown) => errors.push(error) };
  let resolveAppend!: (value: string | null) => void;

  generator.open("country-2");
  const appendRun = submitSampleWrite(editor, generator, "assets/country.wfc.json", () => {
    return new Promise<string | null>((resolve) => {
      resolveAppend = resolve;
    });
  });

  // While append is pending, user types a new rules name.
  generator.editSampleName("fresh-draft");

  resolveAppend("country.wfc.json");
  await appendRun;

  // Draft stays open with the typed name and old rules are not selected.
  expect(generator.store.state.sampleDraft?.name).toBe("fresh-draft");
  expect(generator.changes).toEqual([]);
  expect(errors).toEqual([]);
});

test("editing region width or target rules while a WFC append is pending replaces the draft so old completion does not close the form", async () => {
  const generator = makeGeneratorStub();
  const errors: unknown[] = [];
  const editor = { report: (error: unknown) => errors.push(error) };
  let resolveAppend!: (value: string | null) => void;

  generator.open("country-2", { x: 0, y: 0, width: 3, height: 3 }, "country.wfc.json");
  const appendRun = submitSampleWrite(editor, generator, "assets/country.wfc.json", () => {
    return new Promise<string | null>((resolve) => {
      resolveAppend = resolve;
    });
  });

  // Edit region width while append is still in flight.
  generator.editRegion({ x: 0, y: 0, width: 5, height: 3 });

  resolveAppend("country.wfc.json");
  await appendRun;

  // Form must stay open with the edited region width and must not select the old rules.
  expect(generator.store.state.sampleDraft).toEqual({
    name: "country-2",
    region: { x: 0, y: 0, width: 5, height: 3 },
    targetRules: "country.wfc.json",
  });
  expect(generator.changes).toEqual([]);
  expect(errors).toEqual([]);

  // Same when switching target rules while another append is pending.
  let resolveSecond!: (value: string | null) => void;
  const secondRun = submitSampleWrite(editor, generator, "assets/country.wfc.json", () => {
    return new Promise<string | null>((resolve) => {
      resolveSecond = resolve;
    });
  });
  generator.editTargetRules("other.wfc.json");
  resolveSecond("country.wfc.json");
  await secondRun;

  expect(generator.store.state.sampleDraft).toEqual({
    name: "country-2",
    region: { x: 0, y: 0, width: 5, height: 3 },
    targetRules: "other.wfc.json",
  });
  expect(generator.changes).toEqual([]);
  expect(errors).toEqual([]);
});

test("Finding 2: when new rules are submitted before append finishes, the latest submitted action decides selection regardless of completion order", async () => {
  for (const order of ["append-first", "create-first"] as const) {
    const generator = makeGeneratorStub();
    const errors: unknown[] = [];
    const editor = { report: (error: unknown) => errors.push(error) };
    let resolveAppend!: (value: string | null) => void;
    let resolveCreate!: (value: string | null) => void;

    generator.open("country-2");
    const appendRun = submitSampleWrite(editor, generator, "assets/country.wfc.json", () => {
      return new Promise<string | null>((resolve) => {
        resolveAppend = resolve;
      });
    });

    generator.editSampleName("newer-rules");
    const createRun = submitSampleWrite(editor, generator, "assets/newer-rules.wfc.json", () => {
      return new Promise<string | null>((resolve) => {
        resolveCreate = resolve;
      });
    });

    if (order === "append-first") {
      resolveAppend("country.wfc.json");
      await appendRun;
      // Append finished first: must NOT close or select old rules while newer create is in flight.
      expect(generator.store.state.sampleDraft?.name).toBe("newer-rules");
      expect(generator.changes).toEqual([]);
      resolveCreate("newer-rules.wfc.json");
      await createRun;
    } else {
      resolveCreate("newer-rules.wfc.json");
      await createRun;
      resolveAppend("country.wfc.json");
      await appendRun;
    }

    expect(generator.store.state.sampleDraft).toBeNull();
    expect(generator.changes).toEqual([{ path: "newer-rules.wfc.json" }]);
    expect(errors).toEqual([]);
  }
});

test("Finding 4: WFC sample completion finishes sampling and selects new rules independent of panel mount state", async () => {
  const { editor, session, errors, releaseAll } = makeWfcSessionEditor();
  const generator = makeGeneratorStub();
  const target = makeWfcTarget();
  const region: Rect = { x: 0, y: 0, width: 3, height: 3 };

  generator.open("panel-switch");
  const run = submitSampleWrite(editor, generator, "assets/panel-switch.wfc.json", () =>
    createRules(editor, target, region, "panel-switch", async () => ({})),
  );
  await Bun.sleep(10);

  // No component ref or mounted panel exists here; releasing finishes the sampling session and selects the new rules.
  await releaseAll();
  await run;

  expect(errors).toEqual([]);
  expect(session.data.has("assets/panel-switch.wfc.json")).toBe(true);
  expect(generator.store.state.sampleDraft).toBeNull();
  expect(generator.changes).toEqual([{ path: "panel-switch.wfc.json" }]);
});

test("a completed WFC sample write does not close a cancelled and reopened draft", async () => {
  const generator = makeGeneratorStub();
  const errors: unknown[] = [];
  const editor = { report: (error: unknown) => errors.push(error) };
  let resolveFirst!: (value: string | null) => void;

  generator.open("rules-first");
  const firstRun = submitSampleWrite(editor, generator, "assets/rules-first.wfc.json", () => {
    return new Promise<string | null>((resolve) => {
      resolveFirst = resolve;
    });
  });

  generator.cancel();
  generator.open("rules-second");

  resolveFirst("rules-first.wfc.json");
  await firstRun;

  expect(generator.store.state.sampleDraft?.name).toBe("rules-second");
  expect(generator.changes).toEqual([]);
  expect(errors).toEqual([]);
});

test("overlapping addSamples writes to the same rules file preserve both sample regions via atomic command", async () => {
  const { editor, session, errors, gates, releaseAll } = makeWfcSessionEditor();
  const target = makeWfcTarget();
  const regionA: Rect = { x: 0, y: 0, width: 3, height: 3 };
  const regionB: Rect = { x: 5, y: 0, width: 3, height: 3 };

  const first = addSamplesWith(editor, target, [regionA], "country.wfc.json", async () => ({}));
  await Bun.sleep(10);
  expect(gates).toHaveLength(1);

  const second = addSamplesWith(editor, target, [regionB], "country.wfc.json", async () => ({}));
  await Bun.sleep(10);

  await releaseAll();
  expect(await first).toBe("country.wfc.json");
  expect(await second).toBe("country.wfc.json");
  expect(errors).toEqual([]);

  const saved = session.data.get("assets/country.wfc.json") as unknown as WfcDef;
  expect(saved.samples).toHaveLength(3);
});

function makeProject(
  dataKinds: readonly DataKind[],
  options: { readonly withSceneAuthoring?: boolean; readonly commands?: readonly Command[] } = {},
) {
  const registry = options.withSceneAuthoring
    ? new ComponentRegistry({ names: { layer: ["ground"] } }).use(transform, tilemapAuthoring)
    : new ComponentRegistry();
  const commands = projectCommands({ registry, dataKinds, commands: options.commands ?? [] });
  return editableProject(
    {
      name: "test-project",
      assetsFolder: "assets/",
      startScene: "scenes/main.scene",
      codeHash: "hash",
      playedByCode: [],
      viewSize: { width: 640, height: 360 },
      authoring: { registry, dataKinds },
      commands: [...builtinCommands, ...commands].map(({ name }) => name),
      game: { inputs: {}, configure: () => {} },
    },
    [],
  );
}

test("each editor WFC and tilemap action gates on the exact commands it invokes from the shared catalog", () => {
  // Without wfcKind (like Lampwright): tilemap commands exist, WFC plugin stays disabled.
  const withoutWfc = makeProject([tilesetKind, tilemapKind], {
    withSceneAuthoring: true,
    commands: tilemapCommands,
  });
  expect(withoutWfc.commands.has("tilemap.createTileset")).toBe(true);
  expect(withoutWfc.commands.has("tilemap.createMap")).toBe(true);
  expect(withoutWfc.commands.has("tilemap.addLayer")).toBe(true);
  expect(wfcCapabilities(withoutWfc)).toMatchObject({
    enabled: false,
    canCreateRules: false,
    canAddSamples: false,
    canApply: true,
  });

  // Format-only tilemap (no scene authoring): format commands exist, scene-aware createMap/addLayer do not.
  const formatOnlyTilemap = makeProject([tilesetKind, tilemapKind]);
  expect(formatOnlyTilemap.commands.has("tilemap.paint")).toBe(true);
  expect(formatOnlyTilemap.commands.has("tilemap.createMap")).toBe(false);
  expect(formatOnlyTilemap.commands.has("tilemap.addLayer")).toBe(false);

  // Full Mapmaker (wfcKind + tilemapKind): createRules, addSamples, and apply (tilemap.paint) all enable.
  const withWfc = makeProject([tilesetKind, tilemapKind, wfcKind], {
    withSceneAuthoring: true,
    commands: [...tilemapCommands, generateTiles],
  });
  expect(wfcCapabilities(withWfc)).toEqual({
    hasRulesKind: true,
    canEditRules: true,
    canCreateRules: true,
    canAddSamples: true,
    canApply: true,
    enabled: true,
  });

  // Mapmaker with wfcKind + tilemap format but WITHOUT tilemap commands: sampling/preview enable, Apply disables!
  const wfcWithoutPaint = makeProject([tilesetKind, { ...tilemapKind, commands: [] }, wfcKind]);
  expect(wfcCapabilities(wfcWithoutPaint)).toEqual({
    hasRulesKind: true,
    canEditRules: true,
    canCreateRules: true,
    canAddSamples: true,
    canApply: false,
    enabled: true,
  });
});

test("generating and applying are two actions: the apply key never makes a batch, and a running batch is not made again", async () => {
  const calls: string[] = [];
  const generator: Parameters<typeof wfcActions>[0] = {
    path: "country.wfc.json",
    region: DEFAULT_REGION,
    result: null,
    runState: null,
    start: () => void calls.push("start"),
    apply: async () => void calls.push("apply"),
  };
  const { generate, apply } = wfcActions(generator, { tool: "wfc", canApply: true });
  if (!apply) throw new Error("a project with tilemap.paint can apply");
  expect(generate.shortcut).not.toBe(apply.shortcut);
  expect(apply.blocked?.()).toBe(t.wfc.nothingMade);

  Object.assign(generator, { runState: "running" });
  expect(generate.blocked?.()).toBe(t.wfc.running);

  Object.assign(generator, { runState: "made", result: { seed: 1, seams: [] } });
  expect(generate.blocked?.()).toBeNull();
  expect(actionTitle(generate)).toBe(t.wfc.more);
  expect(apply.blocked?.()).toBeNull();
  await apply.run();
  expect(calls).toEqual(["apply"]);

  // Without tilemap.paint nothing can be applied, so the key of applying does nothing at all.
  expect(wfcActions(generator, { tool: "wfc", canApply: false }).apply).toBeNull();
});
