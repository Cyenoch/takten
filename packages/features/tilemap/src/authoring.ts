import type { DataKind } from "@takten/commands";
import { MAX_AREAS } from "@takten/navigation";
import { defineBuiltinAuthoring, definePreset } from "@takten/scene";
import { Transform2D } from "@takten/transform";

import { TileFocus, TileLayer, TileNavigation, type TilemapGenerators } from "./index";

import { applyMapRules, paintTiles } from "./editing/commands";
import { generatedMapEditing } from "./editing/conversion";
import { addTileLayerCommand, createMapCommand, createTilesetCommand } from "./editing/create";
import { tilemapKind as baseTilemapKind, tilesetKind as baseTilesetKind } from "./editing/kinds";
import { deleteTileLayer, moveTileLayer } from "./editing/layers";

export { applyMapRules, paintTiles } from "./editing/commands";
export { addTileLayerCommand, createMapCommand, createTilesetCommand } from "./editing/create";
export { deleteTileLayer, moveTileLayer } from "./editing/layers";

/** Makes tile sets editable, with `tilemap.createTileset`: list it in `dataKinds` of `src/authoring.ts`. */
export const tilesetKind = {
  ...baseTilesetKind,
  commands: [createTilesetCommand],
} satisfies DataKind;

/**
 * Makes map files editable, with the commands that need nothing but maps: list it in `dataKinds` of
 * `src/authoring.ts`. Layer moves and deletes also update the `TileLayer`s of scenes that show the map.
 */
export const tilemapKind = {
  ...baseTilemapKind,
  commands: [paintTiles, moveTileLayer, deleteTileLayer],
} satisfies DataKind;

/** Register in place of tilemapKind together with tilesetKind, using the runtime's generators. */
export function tilemapKindWithGenerators(generators: TilemapGenerators) {
  const { previewGeneratedMap, convert } = generatedMapEditing(generators);
  return {
    ...tilemapKind,
    previewGeneratedMap,
    commands: [...tilemapKind.commands, convert],
  };
}

/**
 * Commands that need more than map files: `tilemap.createMap` and `tilemap.addLayer` place a `"tilemap/layer"` entity
 * in a scene, `tilemap.applyRules` reads tile sets. List them in `commands` of `src/authoring.ts`; the tools refuse the
 * project if it lacks `authoring`, `tilemapKind` or `tilesetKind`.
 */
export const tilemapCommands = [createMapCommand, addTileLayerCommand, applyMapRules];

export const authoring = defineBuiltinAuthoring({
  // What the plugins derive from a layer, and the mark that `feedNavigation` leaves on it.
  internal: [
    "TileLayerState",
    "TileDualGrid",
    "TileColliderChunk",
    "TileCollidersBuilt",
    "TileOccluderChunk",
  ],
  components: [
    [
      TileFocus,
      {
        title: { "zh-CN": "瓦片加载范围" },
        fields: {
          chunks: { min: 0, max: 32, title: { "zh-CN": "加载区块数" } },
        },
      },
    ],
    [
      TileNavigation,
      {
        title: { "zh-CN": "瓦片导航" },
        fields: {
          order: { title: { "zh-CN": "导航优先级", en: "Navigation priority" } },
          empty: {
            min: 0,
            max: MAX_AREAS - 1,
            title: { "zh-CN": "空白格导航区", en: "Area of empty cells" },
          },
        },
      },
    ],
    [
      TileLayer,
      {
        title: { "zh-CN": "瓦片图层" },
        fields: {
          map: { asset: "tilemap", inSteps: true, title: { "zh-CN": "瓦片地图" } },
          index: { title: { "zh-CN": "地图层序号", en: "Layer of the map" } },
          layer: { names: "layer" },
          tint: { color: true },
          alpha: { min: 0, max: 1, step: 0.01 },
          collision: { title: { "zh-CN": "生成碰撞体", en: "Make colliders" } },
          occlusion: { title: { "zh-CN": "生成遮光体", en: "Make occluders" } },
        },
      },
    ],
  ],
  presets: [
    definePreset({
      id: "tilemap/layer",
      title: { "zh-CN": "瓦片图层" },
      category: "tilemaps",
      components: [
        [Transform2D, {}],
        [TileLayer, {}],
      ],
    }),
  ],
});
