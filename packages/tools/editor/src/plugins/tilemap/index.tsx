import type { TilemapDef } from "@takten/tilemap";
import { Effect, Layer } from "effect";

import { definePlugin, EditorServiceKey, t } from "../../client/api";
import { TOOL, tileActions } from "./actions";
import { tileLayerBounds } from "./bounds";
import { idOf, tilesetForm } from "./create";
import { createTilemapDrafts } from "./createModel";
import { describePainting } from "./describe";
import { MAP_SUFFIX, SET_SUFFIX, tileLayers } from "./model";
import { LevelObjectsPanel } from "./objects";
import { palette } from "./palette";
import { applyTileSet, ShownMaps } from "./shown";
import { createToolState } from "./state";
import { TilesetView } from "./tilesetView";
import { tileTool } from "./tool";
import { toolOptions } from "./toolOptions";

const TILES_ICON = "tileLayer" as const;

/** Painting maps and editing tile sets. What a stroke or a change does is in `@takten/tilemap/editing`. */
export const tilemapPlugin = definePlugin({
  name: "editor-tilemap",
  requires: [EditorServiceKey],
  layer: () =>
    Layer.effectDiscard(
      Effect.gen(function* () {
        const editor = yield* EditorServiceKey;
        const owner = "editor-tilemap";
        const hasTileset =
          editor.project.dataKinds.some((kind) => kind.suffix === SET_SUFFIX) ||
          editor.hasCommand("tilemap.createTileset");
        const hasTilemap =
          editor.project.dataKinds.some((kind) => kind.suffix === MAP_SUFFIX) ||
          editor.hasCommand("tilemap.paint") ||
          editor.hasCommand("tilemap.createMap");
        if (editor.hasCommand("tilemap.placeObjects")) {
          yield* editor.panel(
            {
              id: "level-objects",
              title: t.tilemap.objects,
              icon: "prefab",
              area: "bottom",
              order: 11,
              ownScroll: true,
              render: LevelObjectsPanel,
            },
            owner,
          );
        }
        if (!hasTileset && !hasTilemap) return;
        const state = createToolState();
        const drafts = createTilemapDrafts();
        const shown = new ShownMaps(editor);
        yield* editor.dataFiles(
          {
            suffix: MAP_SUFFIX,
            describe: describePainting,
            apply: (app, path, content) => shown.applyMap(app, path, content),
            remove: (app, path) => shown.removeMap(app, path),
          },
          owner,
        );
        yield* editor.dataFiles({ suffix: SET_SUFFIX, apply: applyTileSet }, owner);
        yield* editor.entityBounds(tileLayerBounds, owner);
        yield* editor.entityIcon({ component: "TileLayer", icon: TILES_ICON }, owner);
        yield* editor.viewportTool(
          {
            id: TOOL,
            title: t.tilemap.tool,
            icon: TILES_ICON,
            shortcut: "T",
            when: "TileLayer",
            options: toolOptions(state),
            create: tileTool(editor, state, shown),
          },
          owner,
        );
        yield* tileActions(editor, state, owner);
        yield* editor.panel(
          {
            id: "tilemap",
            title: t.tilemap.tool,
            icon: TILES_ICON,
            area: "bottom",
            order: 10,
            // Like the one that generates tiles: without a selection it offers the layers, but only once it is opened.
            when: () =>
              editor.selected.length > 0
                ? editor.selected.every(({ components }) => "TileLayer" in components)
                : tileLayers(editor).length > 0,
            empty: () => editor.selected.length === 0,
            ownScroll: true,
            render: palette(state, drafts),
          },
          owner,
        );
        if (hasTileset) {
          yield* editor.fileKind(
            {
              files: SET_SUFFIX,
              title: t.tilemap.tileset,
              icon: TILES_ICON,
              view: TilesetView,
              ...(editor.hasCommand("tilemap.createTileset") && {
                create: {
                  path: editor.assetFileOf("maps/tiles"),
                  form: tilesetForm(drafts.tileset),
                },
              }),
            },
            owner,
          );
        }
        if (hasTilemap) {
          yield* editor.fileKind(
            {
              files: MAP_SUFFIX,
              asset: "tilemap",
              title: t.tilemap.map,
              icon: TILES_ICON,
              place: (map, data) =>
                ((data as TilemapDef | undefined)?.layers ?? []).map(({ name }, index) => ({
                  preset: "tilemap/layer",
                  name: idOf(name),
                  components: { TileLayer: { map, index } },
                })),
            },
            owner,
          );
        }
      }),
    ),
});
