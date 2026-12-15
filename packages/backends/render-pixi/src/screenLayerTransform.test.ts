import { describe, expect, test } from "bun:test";
import { Assets, assetsPlugin } from "@takten/assets";
import { buildApp, createApp } from "@takten/core";
import { buildTestApp, runTest } from "@takten/core/testing";
import type { Mat2d } from "@takten/math";
import { DEFAULT_LAYERS, headlessRender, Render } from "@takten/render";
import { Sprite, spritePlugin, TilingSprite } from "@takten/sprite";
import { fixedGlyphs, pinText, Text2D, textPlugin } from "@takten/text";
import { spawnTilemap, tilemapPlugin, Tilemaps } from "@takten/tilemap";
import { addTransform, GlobalTransform2D, Transform2D, transformPlugin } from "@takten/transform";
import { Effect } from "effect";
import { Container, Sprite as PixiSprite, Texture, type Renderer } from "pixi.js";

import type { PixiRender } from "./backend";
import { DrawList } from "./drawList";
import { pixelsPerUnit, unitsOfLine } from "./drawn";
import {
  createMockGlobalUniforms,
  createMockRunners,
  createMockWebGPUPlatform,
  makePixiRenderPlugin,
  withHeadlessDomAdapter,
} from "./renderTestHarness";
import { createSliceSync } from "./slices";
import { pixiText } from "./text";
import { pixiTilemap } from "./tilemap";
import { createMockCanvas } from "./uiTestHarness";

function createScreenTransformMockRenderer(
  onRenderContainer: (container: Container) => void,
): Renderer {
  const runners = createMockRunners();
  const globalUniforms = createMockGlobalUniforms({ resolution: [800, 600] });
  return {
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
    runners,
    globalUniforms,
    background: { color: 0, colorRgba: [0, 0, 0, 1] },
    view: { texture: { source: { pixelWidth: 800, pixelHeight: 600 } } },
    texture: { initSource() {} },
    resize() {},
    render(opts: { readonly container: Container }) {
      onRenderContainer(opts.container);
    },
    destroy() {},
  } as unknown as Renderer;
}

describe("screenLayerTransform in render-pixi", () => {
  test("PixiRender applies screenLayerTransform to stage and resets stage.localTransform to identity when cleared", async () => {
    const observedStageMatrices: Mat2d[] = [];
    const renderer = createScreenTransformMockRenderer((container) => {
      // Only record the UI stage container (its child layer is named "ui").
      if (container.children.some((c) => c.label === "ui")) {
        const m = container.localTransform;
        observedStageMatrices.push({ a: m.a, b: m.b, c: m.c, d: m.d, tx: m.tx, ty: m.ty });
      }
    });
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
          let pixiRender!: PixiRender;
          const builder = createApp({ maxEntities: 16 })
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
                onCreated: (r) => {
                  pixiRender = r;
                  r.addSync(createSliceSync);
                },
              }),
            )
            .use(textPlugin({ glyphs: fixedGlyphs }))
            .use(pixiText())
            .use(tilemapPlugin())
            .use(pixiTilemap());

          const app = yield* buildApp(builder);
          const render = app.get(Render);
          expect(render).toBe(pixiRender);

          // Spawn screen-layer Text2D, endless TilingSprite, and TileLayer on "ui" (layer 1).
          const uiLayer = DEFAULT_LAYERS.index("ui");
          const texHandle = app.get(Assets).texture("tile.png");

          const textEntity = app.world.spawn();
          addTransform(app.world, textEntity, { x: 120, y: 80 });
          app.world.add(textEntity, Text2D, {
            text: pinText(app.world, "HUD"),
            layer: uiLayer,
            size: 16,
            visible: true,
          });

          const tilingEntity = app.world.spawn();
          addTransform(app.world, tilingEntity, { x: 0, y: 0 });
          app.world.add(tilingEntity, Sprite, {
            texture: texHandle,
            layer: uiLayer,
            visible: true,
          });
          app.world.add(tilingEntity, TilingSprite, { width: 0, height: 0 });

          const tiles = app.get(Tilemaps);
          const tilesetPath = tiles.defineTileSet({
            grid: { shape: "square", width: 16, height: 16 },
            sources: { "1": { texture: "tile.png", columns: 2, rows: 2 } },
          });
          const mapHandle = tiles.define({
            layers: [{ name: "hud", tileset: tilesetPath, chunks: { "0,0": ["1:0,0"] } }],
          });
          const [tileEntity] = spawnTilemap(app, {
            map: mapHandle,
            layer: uiLayer,
          }).layers;
          app.world.set(tileEntity!, Transform2D, { x: 40, y: 20 });
          app.world.flush();

          // 1. Default Play mode (undefined): stage renders at identity.
          app.frame(0);
          expect(observedStageMatrices.at(-1)).toEqual({ a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 });

          // 2. EditView artboard mode: fractional zoom + negative pan applies to stage and all screen syncs.
          const artboard = { a: 0.75, b: 0, c: 0, d: 0.75, tx: -120.25, ty: -45.75 };
          render.setScreenLayerTransform?.(artboard);
          app.frame(0);
          const applied = observedStageMatrices.at(-1)!;
          expect(applied.a).toBeCloseTo(0.75, 5);
          expect(applied.d).toBeCloseTo(0.75, 5);
          expect(applied.tx).toBeCloseTo(-120.25, 5);
          expect(applied.ty).toBeCloseTo(-45.75, 5);

          // 3. Clearing screenLayerTransform restores identity stage transform on the next frame.
          render.setScreenLayerTransform?.(undefined);
          app.frame(0);
          expect(observedStageMatrices.at(-1)).toEqual({ a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 });

          // 4. Singular / non-finite transforms are rejected before reaching TilingSprite/TileLayer syncs.
          expect(() =>
            render.setScreenLayerTransform?.({ a: 0, b: 0, c: 0, d: 0, tx: 0, ty: 0 }),
          ).toThrow(/screenLayerTransform must be finite and invertible/);
        }),
      ),
    );
  });

  test("pixelsPerUnit, unitsOfLine, and DrawList.leaveOut respect screenLayerTransform zoom, pan, negative offsets, and DPR > 1", () => {
    const app = buildTestApp(
      createApp({ maxEntities: 8 })
        .use(transformPlugin)
        .use(assetsPlugin)
        .use(spritePlugin)
        .use(headlessRender()),
    );
    const render = app.get(Render);
    render.resize(800, 600, 2);
    const uiLayer = DEFAULT_LAYERS.index("ui");

    // Unset (Play mode): DPR=2 -> pixelsPerUnit=2, unitsOfLine(2)=2.
    expect(pixelsPerUnit(render, uiLayer)).toBe(2);
    expect(unitsOfLine(render, uiLayer, 2)).toBe(2);

    // Zoomed out to 0.5x at DPR=2 -> pixelsPerUnit=1, unitsOfLine(2)=4.
    render.setScreenLayerTransform?.({ a: 0.5, b: 0, c: 0, d: 0.5, tx: -100, ty: -50 });
    expect(pixelsPerUnit(render, uiLayer)).toBeCloseTo(1, 5);
    expect(unitsOfLine(render, uiLayer, 2)).toBeCloseTo(4, 5);

    const containers = DEFAULT_LAYERS.defs.map(() => new Container());
    const drawList = new DrawList(app, containers, DEFAULT_LAYERS.defs);
    const eFar = app.world.spawn();
    const eOrigin = app.world.spawn();
    app.world.add(eFar, GlobalTransform2D, { a: 1, b: 0, c: 0, d: 1, tx: 1500, ty: 800 });
    app.world.add(eOrigin, GlobalTransform2D, { a: 1, b: 0, c: 0, d: 1, tx: 100, ty: 100 });
    const farSprite = new PixiSprite(Texture.WHITE);
    const originSprite = new PixiSprite(Texture.WHITE);

    // 1. Identity (unset): (1500, 800) with reach 20 is outside 800x600 -> culled; (100, 100) is visible.
    render.setScreenLayerTransform?.(undefined);
    drawList.begin(1);
    expect(
      drawList.show(
        farSprite,
        eFar,
        uiLayer,
        0,
        { a: 1, b: 0, c: 0, d: 1, tx: 1500, ty: 800 },
        0,
        20,
      ),
    ).toBe(false);
    expect(
      drawList.show(
        originSprite,
        eOrigin,
        uiLayer,
        0,
        { a: 1, b: 0, c: 0, d: 1, tx: 100, ty: 100 },
        0,
        20,
      ),
    ).toBe(true);
    drawList.finish();

    // 2. Artboard zoomed 0.5x & panned (-350, -100): (1500, 800) maps to (400, 300) -> visible!
    render.setScreenLayerTransform?.({ a: 0.5, b: 0, c: 0, d: 0.5, tx: -350, ty: -100 });
    drawList.begin(1);
    expect(
      drawList.show(
        farSprite,
        eFar,
        uiLayer,
        0,
        { a: 1, b: 0, c: 0, d: 1, tx: 1500, ty: 800 },
        0,
        20,
      ),
    ).toBe(true);
    drawList.finish();

    // 3. Large negative pan (-500, -500) at 1x moves (100, 100) to (-400, -400) -> culled!
    render.setScreenLayerTransform?.({ a: 1, b: 0, c: 0, d: 1, tx: -500, ty: -500 });
    drawList.begin(1);
    expect(
      drawList.show(
        originSprite,
        eOrigin,
        uiLayer,
        0,
        { a: 1, b: 0, c: 0, d: 1, tx: 100, ty: 100 },
        0,
        20,
      ),
    ).toBe(false);
    drawList.finish();
  });
});
