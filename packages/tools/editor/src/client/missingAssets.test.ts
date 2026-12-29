import { expect, test } from "bun:test";
import { defineComponent, fixedArray, u32 } from "@takten/ecs";
import type { DataKind, DataRoot } from "@takten/commands";
import { authoring as render } from "@takten/render/authoring";
import { ComponentRegistry } from "@takten/scene";
import { authoring as sprite } from "@takten/sprite/authoring";
import { authoring as transform } from "@takten/transform/authoring";

import { t } from "./messages";
import { missingAssets, missingInData } from "./missingAssets";

const registry = new ComponentRegistry({ names: { layer: ["actors"] } }).use(transform).use(sprite);
const FILE = "room.scene";
const assets = new Set(["barrel.png"]);
const placesIn = (document: Parameters<typeof missingAssets>[2]) =>
  missingAssets(registry, FILE, document, assets).map(({ path }) => path);

test("a camera target and texture readers need no disk file, while ordinary files still do", () => {
  const types = new ComponentRegistry({ names: { layer: ["actors"] } })
    .use(transform, render, sprite)
    .register(defineComponent("Feed", { images: fixedArray(u32(0), 2), file: u32(0) }), {
      fields: {
        images: { asset: "texture", inSteps: false },
        file: { asset: "font", inSteps: false },
      },
    });
  const target = "target:portrait";
  const document = {
    entities: {
      portrait: { RenderTarget2D: { texture: target } },
      preview: { Sprite: { texture: target } },
      panel: { Feed: { images: { "01": target, "02": "gone.png" }, file: target } },
    },
  };
  expect(missingAssets(types, FILE, document, assets).map(({ path }) => path)).toEqual([
    "/entities/panel/Feed/images/02",
    "/entities/panel/Feed/file",
  ]);
});

test("a file that is gone is reported where the document names it, also in an instance", () => {
  const barrel = { Sprite: { texture: "barrel.png" } };
  const lamp = { Sprite: { texture: "lamp.png" } };
  const instance = { prefab: "lamp", overrides: { body: { Sprite: { texture: "old.png" } } } };
  expect(placesIn({ entities: { barrel, lamp, instance, empty: { Sprite: {} } } })).toEqual([
    "/entities/lamp/Sprite/texture",
    "/entities/instance/overrides/body/Sprite/texture",
  ]);
  // The same entity under another name, as after a rename.
  expect(placesIn({ entities: { lantern: lamp } })).toEqual(["/entities/lantern/Sprite/texture"]);
});

test("so is every file in a list, and every one that a font names after its own", () => {
  const all = new ComponentRegistry()
    .register(defineComponent("Gallery", { pictures: fixedArray(u32(0), 4) }), {
      fields: { pictures: { asset: "texture", inSteps: false } },
    })
    .register(defineComponent("Label", { font: u32(0), text: u32(0) }), {
      fields: { font: { asset: "font", inSteps: false }, text: { asset: "string" } },
    });
  const font = "main.ttf#italic=gone%26more.ttf&bold=bold.ttf&weights=wght:400";
  const document = {
    entities: {
      wall: { Gallery: { pictures: { "01": "gone.png", "02": "barrel.png#xywh=0,0,8,8" } } },
      sign: { Label: { font, text: "gone.txt" } },
    },
  };
  const present = new Set(["barrel.png", "main.ttf", "bold.ttf"]);
  expect(missingAssets(all, FILE, document, present)).toEqual([
    {
      file: FILE,
      path: "/entities/wall/Gallery/pictures/01",
      message: t.problems.missingAsset("gone.png"),
      severity: "warning",
    },
    {
      file: FILE,
      path: "/entities/sign/Label/font",
      message: t.problems.missingAsset("gone&more.ttf"),
      severity: "warning",
    },
  ]);
});

test("so is one that a data file names, by the format with the longest ending", () => {
  const kind = (suffix: string, assets: DataKind["assets"]): DataKind => ({
    suffix,
    normalize: (raw) => raw as DataRoot,
    serialize: String,
    ...(assets && { assets }),
  });
  const kinds = [
    kind(".json", () => [{ path: ["wrong"], asset: "wrong.png" }]),
    kind(".set.json", (data) =>
      Object.entries(data).map(([key, asset]) => ({ path: [key], asset: String(asset) })),
    ),
  ];
  const data = { a: "barrel.png#xywh=0,0,8,8", b: "gone.png", c: "" };
  expect(missingInData(kinds, "a.set.json", data, assets)).toMatchObject([
    { file: "a.set.json", path: "/b", severity: "warning" },
  ]);
  expect(missingInData(kinds, "a.set.json", data, new Set([...assets, "gone.png"]))).toEqual([]);
});
