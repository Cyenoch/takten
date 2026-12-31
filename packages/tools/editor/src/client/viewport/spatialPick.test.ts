import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { transform3D, Transform3D } from "@takten/transform";
import {
  buildScene,
  ComponentRegistry,
  decodeDocument,
  enterScene,
  provideScenes,
  scenesPlugin,
  presentationPart,
  sourceOfPresentation,
} from "@takten/scene";

import { expect, test } from "bun:test";
import { createWorld } from "@takten/ecs";
import { affine3D } from "@takten/math";
import { view3D, type SpatialPick, type SpatialRender } from "@takten/render";

import type { EditorService } from "../editor";
import { clearDocumentViewFlags, soloEntityVisibility } from "../tree";
import { SpatialSelection } from "./spatialPick";

const view = view3D({
  viewport: { x: 0, y: 0, width: 200, height: 200 },
  pose: affine3D.identity(),
  projection: { kind: "perspective", fovY: 1, near: 0.1, far: 100 },
  clearColor: 0,
});

test("a handle picked while a surface read is pending wins, even with the same selection", async () => {
  const world = createWorld();
  const box = world.spawn();
  const calls: (readonly string[])[] = [];
  const editor = {
    ui: { state: { file: "level.scene", selection: ["eye"] } },
    connection: { state: { documents: new Map() } },
    select: (ids: readonly string[]) => calls.push(ids),
  } as unknown as EditorService;
  const selection = new SpatialSelection(editor);
  let publish: (hit: SpatialPick) => void;
  const response = new Promise<SpatialPick>((resolve) => {
    publish = resolve;
  });
  const spatial: SpatialRender = {
    kind: "rendered",
    bindUniforms() {
      throw new Error("unexpected program");
    },
    setCutaway() {},
    model: () => undefined,
    modelSurface() {
      throw new Error("unexpected surface request");
    },
    pick: () => response,
  };
  const reading = selection.pick(spatial, view, world, 100, 100, false, () => "box");
  selection.select("eye", false);
  publish!({ kind: "hit", world, entity: box });
  await reading;
  expect(calls).toEqual([["eye"]]);

  await selection.pick(spatial, view, world, 100, 100, false, () => "box");
  expect(calls.at(-1)).toEqual(["box"]);
  const other = createWorld();
  expect(other.spawn()).toBe(box);
  await selection.pick(spatial, view, other, 100, 100, false, () => "unrelated");
  expect(calls).toHaveLength(2);

  const file = editor.ui.state.file!;
  const resolved = {
    entities: new Map(
      ["box", "other"].map((id) => [
        id,
        {
          id,
          parent: null,
          components: { Primitive3D: {}, VisibilityRange3D: { chunk: id } },
          inherited: null,
        },
      ]),
    ),
  };
  try {
    const previous = selection.pick(spatial, view, world, 100, 100, false, () => "box");
    soloEntityVisibility(file, resolved, "other", "group");
    await previous;
    expect(calls).toHaveLength(2);
    const miss = selection.pick(
      { ...spatial, pick: async () => ({ kind: "miss" }) },
      view,
      world,
      100,
      100,
      false,
      () => undefined,
    );
    soloEntityVisibility(file, resolved, "box", "group");
    await miss;
    expect(calls).toHaveLength(2);
  } finally {
    clearDocumentViewFlags(file);
  }
});

test("a displayed light selects the authored part and a delayed hit cannot cross scene visits", async () => {
  const app = buildTestApp(
    createApp({ maxEntities: 8, presentationEntities: 8 }).use(scenesPlugin).use(transform3D()),
  );
  const registry = new ComponentRegistry().register(Transform3D);
  const file = "room.scene";
  const prefab = decodeDocument(
    {
      root: "body",
      entities: {
        body: { Transform3D: {} },
        light: { parent: "body", domain: "presentation", Transform3D: { y: 1 } },
      },
    },
    "rig.prefab",
    registry,
  );
  const scene = decodeDocument(
    { entities: { placed: { prefab: "rig" }, sky: { domain: "presentation", Transform3D: {} } } },
    file,
    registry,
  );
  const documents = new Map([
    [file, scene],
    ["rig.prefab", prefab],
  ]);
  provideScenes(app, [buildScene(file, { documents, registry })]);
  const instance = enterScene(app, file);
  app.frame(0);
  let entity = presentationPart(app, instance, "placed/light")!;
  const calls: string[][] = [];
  const editor = {
    ui: { state: { file, selection: [] } },
    connection: { state: { documents } },
    select: (ids: string[]) => calls.push(ids),
  } as unknown as EditorService;
  const selection = new SpatialSelection(editor);
  const spatial: SpatialRender = {
    kind: "rendered",
    bindUniforms() {
      throw new Error("unexpected program");
    },
    setCutaway() {},
    model: () => undefined,
    modelSurface() {
      throw new Error("unexpected surface request");
    },
    pick: async () => ({ kind: "hit", world: app.presentation, entity }),
  };
  const pick = () => selection.pick(spatial, view, app.world, 30, 30, false, () => "game", app);
  await pick();
  expect(calls).toEqual([["placed/light"]]);
  entity = presentationPart(app, instance, "sky")!;
  expect(sourceOfPresentation(app, entity)).toBeUndefined();
  await pick();
  expect(calls).toEqual([["placed/light"], ["sky"]]);
  const locked = new SpatialSelection(editor, (id) => id !== "sky");
  await locked.pick(spatial, view, app.world, 30, 30, false, () => "game", app);
  expect(calls).toHaveLength(2);
  const delayed = pick();
  enterScene(app, file);
  app.frame(0);
  await delayed;
  expect(calls).toHaveLength(2);
});
