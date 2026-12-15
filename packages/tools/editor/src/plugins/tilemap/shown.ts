import type { DataRoot } from "@takten/commands";
import type { App } from "@takten/core";
import {
  Tilemaps,
  withChanges,
  type CellChange,
  type Tilemap,
  type TilemapLayer,
  type TileSetDef,
} from "@takten/tilemap";
import { generatedMapOf, tilemapOf } from "@takten/tilemap/editing";

import type { EditorService } from "../../client/api";
import { mapOf, type LayerTarget } from "./model";

interface Preview {
  readonly app: App;
  readonly path: string;
  readonly map: Tilemap;
}

/** Decides which version of the maps the edit view shows: the session's, or one with a stroke that is not there yet. */
export class ShownMaps {
  private preview: Preview | null = null;
  /** The preview stays until the service has the stroke, whatever it says in between. */
  private held = false;

  constructor(private readonly editor: EditorService) {}

  applyMap(app: App, path: string, content: DataRoot): void {
    if (this.held && this.preview?.app === app && this.preview.path === path) return;
    if (this.preview?.path === path) this.preview = null;
    app.get(Tilemaps).replaceMap(path, generatedMapOf(content, path) ?? tilemapOf(content, path));
  }

  removeMap(app: App, path: string): void {
    if (this.preview?.app === app && this.preview.path === path) {
      this.preview = null;
      this.held = false;
    }
    app.tryGet(Tilemaps)?.removeMap(path);
  }

  /** The layer to paint on: with the strokes that are still on their way. */
  layerOf({ path, index, layer }: LayerTarget): TilemapLayer {
    const pending = this.held && this.preview?.path === path ? this.preview.map : null;
    return pending?.layers[index] ?? layer;
  }

  /** Shows changes to a layer, which are not in the session. */
  show(app: App, target: LayerTarget, layer: TilemapLayer, changes: readonly CellChange[]): void {
    const { path, file, index } = target;
    const base = (this.held && this.preview?.map) || mapOf(this.editor, file);
    if (!base || !app.get(Tilemaps).map(app.get(Tilemaps).file(path))) return;
    const map = { layers: base.layers.with(index, withChanges(layer, changes)) };
    this.preview = { app, path, map };
    app.get(Tilemaps).replaceMap(path, map);
  }

  /** A stroke begins: from now on the session's version does not replace what is shown, until `reset`. */
  hold(): void {
    if (!this.held) this.preview = null;
    this.held = true;
  }

  /** Back to the session's version. */
  reset(): void {
    const { preview } = this;
    this.held = false;
    this.preview = null;
    if (!preview || this.editor.view.state.current?.app !== preview.app) return;
    const map = mapOf(this.editor, this.editor.assetFileOf(preview.path));
    if (map) preview.app.get(Tilemaps).replaceMap(preview.path, map);
  }
}

export const applyTileSet = (app: App, path: string, content: DataRoot): void =>
  app.get(Tilemaps).replaceTileSet(path, content as unknown as TileSetDef);
