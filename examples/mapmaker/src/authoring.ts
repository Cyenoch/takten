import { authoring as camera } from "@takten/camera/authoring";
import { generateTiles, wfcKind } from "@takten/procgen/authoring";
import { DEFAULT_LAYERS } from "@takten/render";
import { authoring as render } from "@takten/render/authoring";
import { ComponentRegistry } from "@takten/scene";
import {
  authoring as tilemap,
  tilemapCommands,
  tilemapKind,
  tilesetKind,
} from "@takten/tilemap/authoring";
import { authoring as transform } from "@takten/transform/authoring";

/** The components that scenes may use. Only the tools load this file. */
export const registry: ComponentRegistry = new ComponentRegistry({
  names: { layer: DEFAULT_LAYERS.defs.map((layer) => layer.name) },
}).use(transform, render, camera, tilemap);

export const dataKinds = [tilesetKind, tilemapKind, wfcKind];
export const commands = [...tilemapCommands, generateTiles];
