import { expect, test } from "bun:test";
import { Assets, assetsPlugin } from "@takten/assets";
import { buildApp, createApp } from "@takten/core";
import { runTest } from "@takten/core/testing";
import { DEFAULT_LAYERS, Render } from "@takten/render";
import { Sprite, spritePlugin } from "@takten/sprite";
import { fixedGlyphs, pinText, Text2D, textPlugin } from "@takten/text";
import {
  packCell,
  parseTilemap,
  spawnPresentationDualGrid,
  spawnPresentationTilemap,
  tilemapPlugin,
  Tilemaps,
  type TilemapDef,
} from "@takten/tilemap";
import { addTransform, transformPlugin } from "@takten/transform";
import { Effect } from "effect";
import type { Container, Renderer } from "pixi.js";

import type { PixiRender } from "./backend";
import {
  createMockGlobalUniforms,
  createMockRunners,
  createMockWebGPUPlatform,
  makePixiRenderPlugin,
  withHeadlessDomAdapter,
} from "./renderTestHarness";
import { PixiText, pixiText } from "./text";
import { pixiTilemap } from "./tilemap";
import { createMockCanvas } from "./uiTestHarness";

const renderer = {
  uid: 1,
  name: "webgpu",
  gl: { getExtension: () => null },
  gc: { now: 1, addResource() {}, addResourceHash() {} },
  limits: { maxTextures: 16 },
  context: {
    webGLVersion: 2,
    extensions: {},
    supports: { nonPowOf2wrapping: true, nonPowOf2mipmaps: true },
  },
  runners: createMockRunners(),
  globalUniforms: createMockGlobalUniforms({ resolution: [800, 600] }),
  background: { color: 0, colorRgba: [0, 0, 0, 1] },
  view: { texture: { source: { pixelWidth: 800, pixelHeight: 600 } } },
  texture: { initSource() {} },
  resize() {},
  render() {},
  destroy() {},
} as unknown as Renderer;

test("the backend draws presentation sprites, text and tile layers once and removes despawned layers", async () => {
  let mapFile: TilemapDef;
  const { platform } = createMockWebGPUPlatform({
    viewport: { width: 800, height: 600 },
    createCanvas: createMockCanvas,
    loadImage: () =>
      Effect.succeed({
        source: { width: 32, height: 32 } as unknown as HTMLImageElement,
        width: 32,
        height: 32,
        close() {},
      }),
  });
  await withHeadlessDomAdapter(() =>
    runTest(
      Effect.gen(function* () {
        let layers: readonly Container[] = [];
        const app = yield* buildApp(
          createApp({ maxEntities: 16, presentationEntities: 8 })
            .use(transformPlugin)
            .use(assetsPlugin)
            .use(spritePlugin)
            .use(
              makePixiRenderPlugin({
                platform,
                providePlatform: true,
                withFrame: true,
                open: async () => ({
                  renderer,
                  backend: "webgl2",
                  readsAstc: false,
                  compile: async () => {},
                }),
                onCreated: (created: PixiRender) => {
                  created.addSync((context) => {
                    layers = context.layers;
                    return { update() {}, dispose() {} };
                  });
                },
              }),
            )
            .use(textPlugin({ glyphs: fixedGlyphs }))
            .use(pixiText())
            .use(
              tilemapPlugin({
                files: { fetchText: () => Effect.succeed(JSON.stringify(mapFile)) },
              }),
            )
            .use(pixiTilemap()),
        );
        expect(app.get(Render)).toBeDefined();
        const visuals = app.presentation;
        const ui = DEFAULT_LAYERS.index("ui");
        const sprite = visuals.spawn();
        addTransform(visuals, sprite, { x: 100, y: 50 });
        visuals.add(sprite, Sprite, { texture: app.get(Assets).texture("tile.png"), layer: ui });
        const label = visuals.spawn();
        addTransform(visuals, label, { x: 300, y: 80 });
        visuals.add(label, Text2D, { text: pinText(visuals, "HUD"), layer: ui, size: 16 });
        const tilemaps = app.get(Tilemaps);
        const tileset = tilemaps.defineTileSet({
          grid: { shape: "square", width: 16, height: 16 },
          sources: { 1: { texture: "tile.png", columns: 1, rows: 1 } },
        });
        const tile = packCell({ source: 1, column: 0, row: 0 });
        const floor = spawnPresentationDualGrid(app, {
          width: 1,
          height: 1,
          tileset,
          maskTiles: Array<number>(16).fill(tile),
          x: 408,
          y: 48,
          layer: ui,
        });
        const mapPath = "decor.tilemap.json";
        mapFile = {
          layers: [
            { name: "left", tileset, offset: [-40, 0], chunks: { "0,0": ["1:0,0"] } },
            { name: "right", tileset, offset: [30, 0], chunks: { "0,0": ["1:0,0"] } },
          ],
        };
        const map = tilemaps.file(mapPath);
        yield* app.get(Assets).whenLoaded();
        const hash = app.world.stateHash();
        const decor = spawnPresentationTilemap(app, { map, x: 580, layer: ui });

        const shown = () =>
          (layers[ui] as Container).children
            .filter((node) => node.visible)
            .map((node) => Math.round(node.localTransform.tx))
            .toSorted((a, b) => a - b);
        app.frame(0);
        app.frame(0);
        // The text is laid out around its place: three glyphs of 8 to the left of the middle.
        expect(shown()).toEqual([100, 288, 400, 540, 610]);
        expect(tilemaps.tryPresentationLayer(decor.layers[1]!)?.get(0, 0)).toBe(tile);
        expect(app.world.stateHash()).toBe(hash);

        tilemaps.replaceMap(
          mapPath,
          parseTilemap(
            JSON.stringify({
              layers: [mapFile.layers[0]!, { ...mapFile.layers[1]!, offset: [60, 0] }],
            }),
            mapPath,
          ),
        );
        app.frame(0);
        expect(shown()).toEqual([100, 288, 400, 540, 640]);

        tilemaps.replaceMap(
          mapPath,
          parseTilemap(JSON.stringify({ layers: [mapFile.layers[0]] }), mapPath),
        );
        app.frame(0);
        expect(shown()).toEqual([100, 288, 400, 540]);
        expect(tilemaps.tryPresentationLayer(decor.layers[1]!)).toBeUndefined();

        visuals.destroyImmediate(decor.root);
        app.frame(0);
        expect(shown()).toEqual([100, 288, 400]);
        expect(tilemaps.tryPresentationLayer(decor.layers[0]!)).toBeUndefined();
        expect(tilemaps.editCount).toBe(0);
        expect(app.world.stateHash()).toBe(hash);

        visuals.destroyImmediate(floor);
        app.frame(0);
        expect(shown()).toEqual([100, 288]);

        // What the texts of both Worlds share begins its frame once: the budget of new glyphs, and what waits
        // for it, are those of one frame.
        let kept = 0;
        app.get(PixiText).registerKeepalive?.(() => {
          kept++;
        });
        app.frame(0);
        expect(kept).toBe(1);
      }),
    ),
  );
});
