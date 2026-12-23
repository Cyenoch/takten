import { expect, test } from "bun:test";
import { createWorld } from "@takten/ecs";
import { affine3D } from "@takten/math";
import { view3D, type SpatialPick, type SpatialRender } from "@takten/render";

import type { EditorService } from "../editor";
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
    setMaterial() {},
    clearMaterial() {},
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
});
