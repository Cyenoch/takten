import { describe, expect, test } from "bun:test";
import { Assets, assetsPlugin } from "@takten/assets";
import { computeSplitScreenLayout } from "@takten/camera";
import { buildApp, createApp, CurrentApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import {
  DEFAULT_LAYERS,
  headlessRender,
  registerRenderComponents,
  Render,
  view2D,
  type RenderFeature,
  type SplitDividerConfig,
} from "@takten/render";
import { spritePlugin } from "@takten/sprite";
import { transformPlugin } from "@takten/transform";
import { Effect, Layer } from "effect";
import { Container, Rectangle, RenderTexture, Texture, type Renderer } from "pixi.js";

import { PixiRender } from "./backend";
import { Compositor } from "./compositor";
import { DrawList } from "./drawList";
import { resolveMultiViewBudget } from "./multiViewBudget";
import {
  createMockOpenWebGPU,
  createMockWebGPUPlatform,
  makePixiRenderPlugin,
  withHeadlessDomAdapter,
} from "./renderTestHarness";
import {
  computeSplitDividerQuads,
  createSplitDividerFeature,
  SplitDividerOverlay,
} from "./splitDivider";
import { alignLogicalViewport, alignNormalizedViewport } from "./viewport";

describe("Seam-free physical pixel viewport alignment", () => {
  test("partitions 2P, 3P, and 4P split layouts across fractional DPR with zero gaps and zero overlap", () => {
    const dprs = [1, 1.25, 1.5, 1.75, 2];
    const sizes: readonly [number, number][] = [
      [101, 101],
      [375, 667],
      [844, 390],
      [1280, 720],
      [2560, 1080],
    ];

    for (const dpr of dprs) {
      for (const [canvasW, canvasH] of sizes) {
        const targetW = Math.round(canvasW * dpr);
        const targetH = Math.round(canvasH * dpr);

        for (const playerCount of [2, 3, 4] as const) {
          const layout = computeSplitScreenLayout(playerCount, canvasW, canvasH);
          const rects = layout.viewports.map(([nx, ny, nw, nh]) =>
            alignNormalizedViewport(nx, ny, nw, nh, targetW, targetH, dpr),
          );
          const allRects = layout.infoPanel
            ? [
                ...rects,
                alignNormalizedViewport(
                  layout.infoPanel[0],
                  layout.infoPanel[1],
                  layout.infoPanel[2],
                  layout.infoPanel[3],
                  targetW,
                  targetH,
                  dpr,
                ),
              ]
            : rects;

          // Every pixel in the target belongs to at most one viewport, and the full union covers targetW * targetH.
          let coveredPixels = 0;
          for (let i = 0; i < allRects.length; i++) {
            const a = allRects[i]!;
            expect(Number.isInteger(a.pxX)).toBe(true);
            expect(Number.isInteger(a.pxY)).toBe(true);
            expect(Number.isInteger(a.pxWidth)).toBe(true);
            expect(Number.isInteger(a.pxHeight)).toBe(true);
            expect(a.pxX).toBeGreaterThanOrEqual(0);
            expect(a.pxY).toBeGreaterThanOrEqual(0);
            expect(a.pxX + a.pxWidth).toBeLessThanOrEqual(targetW);
            expect(a.pxY + a.pxHeight).toBeLessThanOrEqual(targetH);
            coveredPixels += a.pxWidth * a.pxHeight;

            for (let j = i + 1; j < allRects.length; j++) {
              const b = allRects[j]!;
              const overlapX =
                Math.min(a.pxX + a.pxWidth, b.pxX + b.pxWidth) - Math.max(a.pxX, b.pxX);
              const overlapY =
                Math.min(a.pxY + a.pxHeight, b.pxY + b.pxHeight) - Math.max(a.pxY, b.pxY);
              expect(overlapX > 0 && overlapY > 0).toBe(false);
            }
          }
          expect(coveredPixels).toBe(targetW * targetH);

          // Logical viewport alignment produces identical physical pixel bounds.
          for (let i = 0; i < layout.viewports.length; i++) {
            const [nx, ny, nw, nh] = layout.viewports[i]!;
            const logical = alignLogicalViewport(
              { x: nx * canvasW, y: ny * canvasH, width: nw * canvasW, height: nh * canvasH },
              canvasW,
              canvasH,
              targetW,
              targetH,
              dpr,
            );
            expect(logical.pxX).toBe(rects[i]!.pxX);
            expect(logical.pxY).toBe(rects[i]!.pxY);
            expect(logical.pxWidth).toBe(rects[i]!.pxWidth);
            expect(logical.pxHeight).toBe(rects[i]!.pxHeight);
          }
        }
      }
    }
  });

  test("clamps out-of-bounds viewports to [0, target] and rejects non-finite or invalid inputs", () => {
    const clipped = alignNormalizedViewport(-0.25, 0.5, 0.5, 1.0, 200, 100, 1);
    expect(clipped).toEqual({
      pxX: 0,
      pxY: 50,
      pxWidth: 50,
      pxHeight: 50,
      x: 0,
      y: 50,
      width: 50,
      height: 50,
    });

    const offscreen = alignNormalizedViewport(1.2, 0, 0.5, 1, 200, 100, 1);
    expect(offscreen.pxWidth).toBe(0);

    expect(() => alignNormalizedViewport(NaN, 0, 0.5, 1, 200, 100, 1)).toThrow(/normX/);
    expect(() => alignNormalizedViewport(0, 0, Infinity, 1, 200, 100, 1)).toThrow(/normW/);
    expect(() => alignNormalizedViewport(0, 0, 1, 1, -1, 100, 1)).toThrow(/target/);
    expect(() => alignNormalizedViewport(0, 0, 1, 1, 100.5, 100, 1)).toThrow(/integers/);
    expect(() =>
      alignLogicalViewport({ x: 0, y: 0, width: 100, height: 100 }, 0, 100, 100, 100, 1),
    ).toThrow(/canvas/);

    const negZero = alignNormalizedViewport(-0, -0, 1, 1, 100, 100, 1);
    expect(Object.is(negZero.pxX, 0)).toBe(true);
    expect(Object.is(negZero.pxY, 0)).toBe(true);
    expect(Object.is(negZero.x, 0)).toBe(true);
    expect(Object.is(negZero.y, 0)).toBe(true);
  });

  test("PixiRender slot() aligns split-screen target frames seamlessly under fractional DPR", async () => {
    await withHeadlessDomAdapter(async () => {
      const { platform } = createMockWebGPUPlatform({ viewport: { width: 101, height: 101 } });
      const viewTargets: Array<{
        x: number;
        y: number;
        width: number;
        height: number;
        label?: string;
      }> = [];
      const fake = createMockOpenWebGPU({
        render: (opts) => {
          const t = opts.target as Texture | undefined;
          if (t && opts.container?.label === "backdrop") {
            viewTargets.push({
              x: t.frame.x,
              y: t.frame.y,
              width: t.frame.width,
              height: t.frame.height,
            });
          }
        },
      });

      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            let render!: PixiRender;
            const app = yield* buildApp(
              createApp({ maxEntities: 8 })
                .use(transformPlugin)
                .use(assetsPlugin)
                .use(spritePlugin)
                .use(
                  makePixiRenderPlugin({
                    platform,
                    open: async () => fake.opened,
                    onCreated: (built) => {
                      render = built;
                    },
                  }),
                ),
            );
            render.resize(101, 101, 1.25);
            const targetW = Math.round(101 * 1.25); // 126
            const cam0 = app.world.spawn();
            const cam1 = app.world.spawn();
            render.setViews([
              view2D({
                camera: cam0,
                x: 0,
                y: 0,
                zoom: 1,
                rotation: 0,
                viewport: { x: 0, y: 0, width: 50.5, height: 101 },
                clearColor: 0x111111,
              }),
              view2D({
                camera: cam1,
                x: 10,
                y: 0,
                zoom: 1,
                rotation: 0,
                viewport: { x: 50.5, y: 0, width: 50.5, height: 101 },
                clearColor: 0x222222,
              }),
            ]);
            app.step();
            render.frame(1, 1 / 60);

            expect(viewTargets).toHaveLength(2);
            const px0 = Math.round(viewTargets[0]!.x * 1.25);
            const pw0 = Math.round(viewTargets[0]!.width * 1.25);
            const px1 = Math.round(viewTargets[1]!.x * 1.25);
            const pw1 = Math.round(viewTargets[1]!.width * 1.25);
            expect(px0).toBe(0);
            expect(px0 + pw0).toBe(px1);
            expect(px1 + pw1).toBe(targetW);
          }),
        ),
      );
    });
  });
});

describe("afterUI postScope: per-view vs screen", () => {
  test("executes per-view passes once per active view with view metadata/frame and screen passes once across full screen", async () => {
    await withHeadlessDomAdapter(async () => {
      const { platform } = createMockWebGPUPlatform({ viewport: { width: 800, height: 600 } });
      const fake = createMockOpenWebGPU();

      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            let render!: PixiRender;
            const app = yield* buildApp(
              createApp({ maxEntities: 16 })
                .use(transformPlugin)
                .use(assetsPlugin)
                .use(spritePlugin)
                .use(
                  makePixiRenderPlugin({
                    platform,
                    open: async () => fake.opened,
                    onCreated: (built) => {
                      render = built;
                    },
                  }),
                ),
            );

            const cam0 = app.world.spawn();
            const cam1 = app.world.spawn();
            const v0 = view2D({
              camera: cam0,
              x: 0,
              y: 0,
              zoom: 1,
              rotation: 0,
              viewport: { x: 0, y: 0, width: 400, height: 600 },
              clearColor: 0x101010,
            });
            const v1 = view2D({
              camera: cam1,
              x: 50,
              y: 0,
              zoom: 1,
              rotation: 0,
              viewport: { x: 400, y: 0, width: 400, height: 600 },
              clearColor: 0x202020,
            });
            render.setViews([v0, v1]);

            const perViewCalls: Array<{
              camera: number;
              width: number;
              height: number;
              frameX: number;
              frameW: number;
            }> = [];
            const screenCalls: Array<{
              width: number;
              height: number;
              isRootTexture: boolean;
            }> = [];
            const defaultCalls: number[] = [];

            render.addFeature({
              id: "per-view-hud",
              hook: "afterUI",
              postScope: "per-view",
              isActive: () => true,
              record(builder, ctx) {
                builder.declarePass({
                  name: "perViewPass",
                  reads: [ctx.outputTarget],
                  writes: [ctx.outputTarget],
                  execute(passCtx) {
                    const tex = passCtx.texture<Texture>(ctx.outputTarget);
                    perViewCalls.push({
                      camera: ctx.view.camera,
                      width: ctx.width,
                      height: ctx.height,
                      frameX: tex.frame.x,
                      frameW: tex.frame.width,
                    });
                  },
                });
              },
            });

            render.addFeature({
              id: "screen-hud",
              hook: "afterUI",
              postScope: "screen",
              isActive: () => true,
              record(builder, ctx) {
                builder.declarePass({
                  name: "screenPass",
                  reads: [ctx.outputTarget],
                  writes: [ctx.outputTarget],
                  execute(passCtx) {
                    const tex = passCtx.texture<Texture>(ctx.outputTarget);
                    screenCalls.push({
                      width: ctx.width,
                      height: ctx.height,
                      isRootTexture: tex === fake.renderer.view.texture,
                    });
                  },
                });
              },
            });

            render.addFeature({
              id: "default-after-ui",
              hook: "afterUI",
              isActive: () => true,
              record(builder, ctx) {
                builder.declarePass({
                  name: "defaultPass",
                  reads: [ctx.outputTarget],
                  writes: [ctx.outputTarget],
                  execute() {
                    defaultCalls.push(ctx.width);
                  },
                });
              },
            });

            app.step();
            render.frame(1, 1 / 60);

            expect(perViewCalls).toEqual([
              { camera: cam0, width: 400, height: 600, frameX: 0, frameW: 400 },
              { camera: cam1, width: 400, height: 600, frameX: 400, frameW: 400 },
            ]);
            expect(screenCalls).toEqual([{ width: 800, height: 600, isRootTexture: true }]);
            expect(defaultCalls).toEqual([800]);

            // Subsequent steady-state frames execute per-view and screen passes consistently.
            perViewCalls.length = 0;
            screenCalls.length = 0;
            render.frame(1, 1 / 60);
            expect(perViewCalls).toHaveLength(2);
            expect(screenCalls).toHaveLength(1);

            // Invalid postScope fails fast at addFeature boundary.
            expect(() =>
              render.addFeature({
                id: "bad-scope",
                hook: "afterUI",
                postScope: "invalid" as "screen",
                isActive: () => true,
                record: () => {},
              }),
            ).toThrow(/postScope/);
          }),
        ),
      );
    });
  });

  test("WebGL2 per-view afterUI isolates scissor to output passes only, disables during transient passes, and restores prior scissor state", () => {
    withHeadlessDomAdapter(() => {
      const app = buildTestApp(
        createApp({ maxEntities: 8 })
          .use(transformPlugin)
          .use(assetsPlugin)
          .use(spritePlugin)
          .use(headlessRender()),
      );
      const SCISSOR_TEST = 0x0c11;
      const SCISSOR_BOX = 0x0c10;
      let scissorEnabled = true;
      let scissorBox = new Int32Array([10, 20, 300, 200]);

      const rootSource = {
        pixelWidth: 800,
        pixelHeight: 600,
        width: 800,
        height: 600,
        _resolution: 1,
        resolution: 1,
        format: "rgba8unorm",
      };
      const rootTexture = { source: rootSource, frame: new Rectangle(0, 0, 800, 600) } as Texture;
      const gl = {
        SCISSOR_TEST,
        SCISSOR_BOX,
        isEnabled: (cap: number) => (cap === SCISSOR_TEST ? scissorEnabled : false),
        getParameter: (pname: number) =>
          pname === SCISSOR_BOX ? new Int32Array(scissorBox) : undefined,
        enable: (cap: number) => {
          if (cap === SCISSOR_TEST) scissorEnabled = true;
        },
        disable: (cap: number) => {
          if (cap === SCISSOR_TEST) scissorEnabled = false;
        },
        scissor: (x: number, y: number, w: number, h: number) => {
          scissorBox = new Int32Array([x, y, w, h]);
        },
      };
      const fakeRenderer = {
        name: "webgl",
        gl,
        view: { texture: rootTexture },
        render() {},
      } as unknown as Renderer;

      const containers = DEFAULT_LAYERS.defs.map(() => new Container());
      const worldRoot = new Container();
      const features: RenderFeature[] = [];
      const compositor = new Compositor(fakeRenderer, {
        app: app as never,
        layers: DEFAULT_LAYERS,
        world: worldRoot,
        containers,
        drawList: new DrawList(app as never, containers, DEFAULT_LAYERS.defs),
        textureOf: () => Texture.WHITE,
        shaderOf: () => undefined,
        halfFloat: false,
        antialias: false,
        features: () => features,
      });

      const passStates: Array<{
        pass: string;
        enabled: boolean;
        box: number[];
      }> = [];
      let throwInPass = false;

      features.push({
        id: "multi-pass-per-view",
        hook: "afterUI",
        postScope: "per-view",
        isActive: () => true,
        record(builder, ctx) {
          const scratch = builder.createTexture("scratch", {
            width: ctx.width,
            height: ctx.height,
            resolution: ctx.pixelRatio,
            format: "rgba8unorm",
          });
          builder.declarePass({
            name: "transientPass",
            reads: [],
            writes: [scratch],
            execute() {
              passStates.push({
                pass: "transientPass",
                enabled: scissorEnabled,
                box: Array.from(scissorBox),
              });
            },
          });
          builder.declarePass({
            name: "outputPass",
            reads: [scratch],
            writes: [ctx.outputTarget],
            execute() {
              passStates.push({
                pass: "outputPass",
                enabled: scissorEnabled,
                box: Array.from(scissorBox),
              });
              if (throwInPass) throw new Error("boom");
            },
          });
        },
      });

      // 2P L/R: View 0 = [0, 0, 400, 600], View 1 = [400, 0, 400, 600]
      const slotLeft = { source: rootSource, frame: new Rectangle(0, 0, 400, 600) } as Texture;
      const slotRight = { source: rootSource, frame: new Rectangle(400, 0, 400, 600) } as Texture;
      const viewLeft = view2D({
        x: 0,
        y: 0,
        zoom: 1,
        rotation: 0,
        viewport: { x: 0, y: 0, width: 400, height: 600 },
        clearColor: 0,
      });
      const viewRight = view2D({
        x: 0,
        y: 0,
        zoom: 1,
        rotation: 0,
        viewport: { x: 400, y: 0, width: 400, height: 600 },
        clearColor: 0,
      });

      compositor.drawAfterUI(viewLeft, slotLeft, 1, "per-view");
      compositor.drawAfterUI(viewRight, slotRight, 1, "per-view");

      expect(passStates).toEqual([
        { pass: "transientPass", enabled: false, box: [10, 20, 300, 200] },
        { pass: "outputPass", enabled: true, box: [0, 0, 400, 600] },
        { pass: "transientPass", enabled: false, box: [10, 20, 300, 200] },
        { pass: "outputPass", enabled: true, box: [400, 0, 400, 600] },
      ]);
      // Symmetrically restored prevScissorTest=true and prevScissorBox=[10,20,300,200].
      expect(scissorEnabled).toBe(true);
      expect(Array.from(scissorBox)).toEqual([10, 20, 300, 200]);

      // 2P T/B: top view maps to bottom-up GL y=300..600, bottom view maps to y=0..300.
      passStates.length = 0;
      const slotTop = { source: rootSource, frame: new Rectangle(0, 0, 800, 300) } as Texture;
      const slotBottom = { source: rootSource, frame: new Rectangle(0, 300, 800, 300) } as Texture;
      const viewTop = view2D({
        x: 0,
        y: 0,
        zoom: 1,
        rotation: 0,
        viewport: { x: 0, y: 0, width: 800, height: 300 },
        clearColor: 0,
      });
      const viewBottom = view2D({
        x: 0,
        y: 0,
        zoom: 1,
        rotation: 0,
        viewport: { x: 0, y: 300, width: 800, height: 300 },
        clearColor: 0,
      });
      compositor.drawAfterUI(viewTop, slotTop, 1, "per-view");
      compositor.drawAfterUI(viewBottom, slotBottom, 1, "per-view");
      expect(passStates[1]).toEqual({ pass: "outputPass", enabled: true, box: [0, 300, 800, 300] });
      expect(passStates[3]).toEqual({ pass: "outputPass", enabled: true, box: [0, 0, 800, 300] });

      // Exception during output pass still restores prior scissor state symmetrically.
      throwInPass = true;
      expect(() => compositor.drawAfterUI(viewLeft, slotLeft, 1, "per-view")).toThrow(/boom/);
      expect(scissorEnabled).toBe(true);
      expect(Array.from(scissorBox)).toEqual([10, 20, 300, 200]);

      compositor.dispose();
    });
  });
});

describe("Lightweight SplitDivider overlay", () => {
  test("renders SplitScreenLayout.dividers and explicit oriented segments with logical/physical thickness and zero extra RTs", async () => {
    const layout = computeSplitScreenLayout(4, 1280, 720);
    const config: SplitDividerConfig = {
      segments: layout.dividers,
      thickness: 4,
      unit: "physical",
      color: 0xff8800,
      alpha: 0.75,
    };

    await withHeadlessDomAdapter(async () => {
      const { platform } = createMockWebGPUPlatform({ viewport: { width: 100, height: 100 } });
      let dividerDraws = 0;
      let dividerSpriteCount = 0;
      const fake = createMockOpenWebGPU({
        render: (opts) => {
          const c = opts.container as Container | undefined;
          if (c?.label === "splitDividers") {
            dividerDraws++;
            dividerSpriteCount = c.children.filter((ch) => ch.visible).length;
          }
        },
      });

      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            let render!: PixiRender;
            const built = yield* buildApp(
              createApp({ maxEntities: 8 })
                .use(transformPlugin)
                .use(assetsPlugin)
                .use(spritePlugin)
                .use(
                  makePixiRenderPlugin({
                    platform,
                    open: async () => fake.opened,
                    onCreated: (r) => {
                      render = r;
                    },
                  }),
                ),
            );
            render.resize(100, 100, 1.5);
            render.setSplitDividers(config);

            built.step();
            render.frame(1, 1 / 60);
            expect(dividerDraws).toBe(1);
            expect(dividerSpriteCount).toBe(2);

            // Clearing dividers stops drawing them.
            dividerDraws = 0;
            render.setSplitDividers(undefined);
            render.frame(1, 1 / 60);
            expect(dividerDraws).toBe(0);

            // Explicit { orientation, position, start, end } segments via RenderFeature hook.
            const removeFeature = render.addFeature(
              createSplitDividerFeature(() => render.pixiRenderer, {
                segments: [
                  { orientation: "vertical", position: 0.5, start: 0, end: 1 },
                  { orientation: "horizontal", position: 0.5, start: 0.5, end: 1 },
                ],
                thickness: 2,
                unit: "logical",
                color: 0xffffff,
                alpha: 1,
              }),
            );
            render.frame(1, 1 / 60);
            expect(dividerDraws).toBe(1);
            expect(dividerSpriteCount).toBe(2);
            removeFeature();
          }),
        ),
      );
    });
  });

  test("computes exact pixel-aligned divider quads for logical and physical units under fractional DPR", () => {
    const layout = computeSplitScreenLayout(4, 101, 101);
    const quads = computeSplitDividerQuads(
      {
        segments: layout.dividers,
        thickness: 2,
        unit: "physical",
        color: 0x336699,
        alpha: 0.5,
      },
      101,
      101,
      1.25,
    );
    expect(quads).toHaveLength(2);
    // target = round(101 * 1.25) = 126; center = round(0.5 * 126) = 63; [62, 64) -> width 2 / 1.25 = 1.6
    expect(quads[0]!.x).toBeCloseTo(62 / 1.25, 6);
    expect(quads[0]!.width).toBeCloseTo(2 / 1.25, 6);
    expect(quads[0]!.height).toBeCloseTo(126 / 1.25, 6);
    expect(quads[1]!.y).toBeCloseTo(62 / 1.25, 6);
    expect(quads[1]!.height).toBeCloseTo(2 / 1.25, 6);
    expect(quads[1]!.color).toBe(0x336699);
    expect(quads[1]!.alpha).toBe(0.5);

    const logicalQuads = computeSplitDividerQuads(
      {
        segments: [{ orientation: "vertical", position: 0.5, start: 0, end: 1 }],
        thickness: 2,
        unit: "logical",
      },
      100,
      100,
      1.5,
    );
    // 2 logical * 1.5 DPR = 3 physical px
    expect(logicalQuads).toHaveLength(1);
    expect(Math.round(logicalQuads[0]!.width * 1.5)).toBe(3);

    expect(
      computeSplitDividerQuads({ segments: layout.dividers, thickness: 0 }, 100, 100, 1),
    ).toEqual([]);
    expect(computeSplitDividerQuads({ segments: layout.dividers, alpha: 0 }, 100, 100, 1)).toEqual(
      [],
    );

    // Offscreen negative segment must not clamp onto the visible screen edge.
    expect(
      computeSplitDividerQuads(
        {
          segments: [{ orientation: "vertical", position: -1.0, start: 0, end: 1 }],
          thickness: 4,
          unit: "physical",
        },
        100,
        100,
        1,
      ),
    ).toEqual([]);

    // Border dividers at position 0 and 1 clip symmetrically (half-thickness inside screen).
    const leftEdge = computeSplitDividerQuads(
      {
        segments: [{ orientation: "vertical", position: 0, start: 0, end: 1 }],
        thickness: 4,
        unit: "physical",
      },
      100,
      100,
      1,
    );
    const rightEdge = computeSplitDividerQuads(
      {
        segments: [{ orientation: "vertical", position: 1, start: 0, end: 1 }],
        thickness: 4,
        unit: "physical",
      },
      100,
      100,
      1,
    );
    expect(leftEdge[0]!.x).toBe(0);
    expect(leftEdge[0]!.width).toBe(2);
    expect(rightEdge[0]!.x).toBe(98);
    expect(rightEdge[0]!.width).toBe(2);
  });

  test("createSplitDividerFeature validates invalid configs, supports destroy/removeFeature cleanup, and forgets draw calls on renderer change", () => {
    const mockRendererA = {
      name: "webgl",
      view: { texture: Texture.WHITE },
      render() {},
    } as unknown as Renderer;
    const mockRendererB = {
      name: "webgl",
      view: { texture: Texture.WHITE },
      render() {},
    } as unknown as Renderer;

    expect(() =>
      createSplitDividerFeature(mockRendererA, {
        segments: [{ x1: 0.5, y1: 0, x2: 0.5, y2: 1 }],
        thickness: -1,
      }),
    ).toThrow(/thickness/);

    let dynamicCfg: SplitDividerConfig = {
      segments: [{ x1: 0.5, y1: 0, x2: 0.5, y2: 1 }],
      thickness: NaN,
    };
    const dynFeature = createSplitDividerFeature(mockRendererA, () => dynamicCfg);
    expect(() => dynFeature.isActive({} as never, {} as never, "high")).toThrow(/thickness/);
    dynamicCfg = { segments: [{ x1: 0.5, y1: 0, x2: 0.5, y2: 1 }], thickness: 2 };
    expect(dynFeature.isActive({} as never, {} as never, "high")).toBe(true);
    dynFeature.destroy();

    const overlay = new SplitDividerOverlay();
    overlay.update(dynamicCfg, 100, 100, 1);
    overlay.draw(mockRendererA);
    overlay.container.renderGroup = {
      structureDidChange: false,
      removeChildren() {},
      destroy() {},
    } as never;
    overlay.draw(mockRendererB);
    expect(overlay.container.renderGroup?.structureDidChange).toBe(true);
    overlay.destroy();
  });

  test("PixiRender.dispose() destroys SplitDividerOverlay even when renderer is absent during failed recovery", async () => {
    await withHeadlessDomAdapter(async () => {
      const { platform } = createMockWebGPUPlatform({ viewport: { width: 100, height: 100 } });
      const fake = createMockOpenWebGPU();
      let render!: PixiRender;

      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const app = yield* buildApp(
              createApp({ maxEntities: 8 })
                .use(transformPlugin)
                .use(assetsPlugin)
                .use(spritePlugin)
                .use(
                  makePixiRenderPlugin({
                    platform,
                    open: async () => fake.opened,
                    onCreated: (built) => {
                      render = built;
                    },
                  }),
                ),
            );
            render.setSplitDividers({ segments: [{ x1: 0.5, y1: 0, x2: 0.5, y2: 1 }] });
            app.step();
            render.frame(1, 1 / 60);
            const overlay = (render as unknown as { splitDividerOverlay?: SplitDividerOverlay })
              .splitDividerOverlay;
            expect(overlay).toBeDefined();
            // Clear renderer like recover() does before scope exits and calls dispose().
            (render as unknown as { renderer: Renderer | undefined }).renderer = undefined;
          }),
        ),
      );
      expect(
        (render as unknown as { splitDividerOverlay?: SplitDividerOverlay }).splitDividerOverlay,
      ).toBeUndefined();
    });
  });

  test("rejects invalid SplitDividerConfig with contextual error messages", async () => {
    await withHeadlessDomAdapter(async () => {
      const { platform } = createMockWebGPUPlatform();
      const fake = createMockOpenWebGPU();
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const app = yield* buildApp(
              createApp({ maxEntities: 4 })
                .use(transformPlugin)
                .use(assetsPlugin)
                .use(spritePlugin)
                .use(
                  makePixiRenderPlugin({
                    platform,
                    open: async () => fake.opened,
                  }),
                ),
            );
            const render = app.get(Render);
            expect(() =>
              render.setSplitDividers?.({
                segments: [{ x1: 0.5, y1: 0, x2: 0.5, y2: 1 }],
                thickness: -1,
              }),
            ).toThrow(/thickness/);
            expect(() =>
              render.setSplitDividers?.({
                segments: [{ x1: 0.5, y1: 0, x2: 0.5, y2: 1 }],
                alpha: 1.5,
              }),
            ).toThrow(/alpha/);
            expect(() =>
              render.setSplitDividers?.({ segments: [{ x1: NaN, y1: 0, x2: 0.5, y2: 1 }] }),
            ).toThrow(/segments\[0\]/);
            expect(() =>
              render.setSplitDividers?.({
                segments: [{ orientation: "diagonal" as "vertical", position: 0.5 }],
              }),
            ).toThrow(/orientation/);
          }),
        ),
      );
    });
  });
});

test("a runtime pixel ratio cap applies immediately and survives platform resize", async () => {
  await withHeadlessDomAdapter(() => {
    const { basePlatform, platform } = createMockWebGPUPlatform();
    basePlatform.setViewport({ devicePixelRatio: 2 });
    const fake = createMockOpenWebGPU();
    const sizes: number[][] = [];
    fake.renderer.resize = (w, h, ratio = 1) => sizes.push([w, h, ratio]);
    return Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const app = yield* buildApp(
            createApp()
              .use(transformPlugin)
              .use(assetsPlugin)
              .use(spritePlugin)
              .use(makePixiRenderPlugin({ platform, open: async () => fake.opened })),
          );
          const render = app.get(Render);
          render.setMaxPixelRatio(1.25);
          expect(render.size).toEqual({ width: 320, height: 180, pixelRatio: 1.25 });
          expect(sizes.at(-1)).toEqual([320, 180, 1.25]);

          basePlatform.setViewport({ width: 400, height: 240, devicePixelRatio: 3 });
          expect(render.size).toEqual({ width: 400, height: 240, pixelRatio: 1.25 });
          expect(sizes.at(-1)).toEqual([400, 240, 1.25]);

          render.setMaxPixelRatio(2.5);
          expect(sizes.at(-1)).toEqual([400, 240, 2.5]);
        }),
      ),
    );
  });
});

describe("Multi-view mobile GPU budget clamping", () => {
  test("resolveMultiViewBudget caps DPR <= 1.5 for 2-3 views and <= 1.25 for 4+ views on mobile/non-high, leaving 1P and desktop high-tier untouched", () => {
    expect(
      resolveMultiViewBudget({
        activeViewCount: 1,
        requestedPixelRatio: 2,
        quality: "low",
        mobile: true,
      }),
    ).toEqual({
      clamped: false,
      effectivePixelRatio: 2,
      maxPixelRatio: undefined,
      suppressBackdropBlur: false,
    });

    expect(
      resolveMultiViewBudget({
        activeViewCount: 4,
        requestedPixelRatio: 2,
        quality: "high",
        mobile: false,
      }),
    ).toEqual({
      clamped: false,
      effectivePixelRatio: 2,
      maxPixelRatio: undefined,
      suppressBackdropBlur: false,
    });

    expect(
      resolveMultiViewBudget({
        activeViewCount: 2,
        requestedPixelRatio: 2,
        quality: "low",
        mobile: true,
      }),
    ).toEqual({
      clamped: true,
      effectivePixelRatio: 1.5,
      maxPixelRatio: 1.5,
      suppressBackdropBlur: true,
    });

    expect(
      resolveMultiViewBudget({
        activeViewCount: 3,
        requestedPixelRatio: 1.75,
        quality: "medium",
        mobile: false,
      }),
    ).toEqual({
      clamped: true,
      effectivePixelRatio: 1.5,
      maxPixelRatio: 1.5,
      suppressBackdropBlur: true,
    });

    expect(
      resolveMultiViewBudget({
        activeViewCount: 4,
        requestedPixelRatio: 2,
        quality: "low",
        mobile: true,
      }),
    ).toEqual({
      clamped: true,
      effectivePixelRatio: 1.25,
      maxPixelRatio: 1.25,
      suppressBackdropBlur: true,
    });

    expect(
      resolveMultiViewBudget({
        activeViewCount: 4,
        requestedPixelRatio: 2,
        quality: "low",
        mobile: true,
        mode: "disabled",
      }),
    ).toEqual({
      clamped: false,
      effectivePixelRatio: 2,
      maxPixelRatio: undefined,
      suppressBackdropBlur: false,
    });
  });

  test("PixiRender clamps DPR across 1P -> 2P -> 4P -> 1P transitions and suppresses sceneRt uiBackdropBlur allocation", async () => {
    await withHeadlessDomAdapter(async () => {
      // Mobile mini-game platform starts with mobile: true.
      const { platform } = createMockWebGPUPlatform({
        name: "wechat",
        viewport: { width: 800, height: 600 },
      });
      const resizeCalls: number[] = [];
      const stageRenderTargets: Array<{
        canvas: boolean;
        isRenderTexture: boolean;
      }> = [];
      const fake = createMockOpenWebGPU({
        render: (opts) => {
          const c = opts.container as Container | undefined;
          if (c?.label !== "world" && c?.label !== "backdrop" && c?.label !== "splitDividers") {
            stageRenderTargets.push({
              canvas: opts.target === fake.renderer.view.texture,
              isRenderTexture: opts.target instanceof RenderTexture,
            });
          }
        },
      });
      const origResize = fake.renderer.resize.bind(fake.renderer);
      fake.renderer.resize = (w: number, h: number, res?: number) => {
        if (res !== undefined) resizeCalls.push(res);
        origResize(w, h, res);
      };

      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            let render!: PixiRender;
            const app = yield* buildApp(
              createApp({ maxEntities: 16 })
                .use(transformPlugin)
                .use(assetsPlugin)
                .use(spritePlugin)
                .use(
                  makePixiRenderPlugin({
                    platform,
                    open: async () => fake.opened,
                    onCreated: (built) => {
                      render = built;
                    },
                  }),
                ),
            );
            let wantBackdrop = true;
            render.addSync(() => ({
              update() {},
              needsBackdropTarget: () => wantBackdrop,
              dispose() {},
            }));

            // Force medium quality so backdropBlur is eligible when unclamped.
            render.setQuality("medium");
            render.resize(800, 600, 2);
            expect(render.size.pixelRatio).toBe(2);

            const makeSplitViews = (count: 1 | 2 | 4) => {
              const layout = computeSplitScreenLayout(count, 800, 600);
              return layout.viewports.map(([nx, ny, nw, nh]) =>
                view2D({
                  camera: app.world.spawn(),
                  x: 0,
                  y: 0,
                  zoom: 1,
                  rotation: 0,
                  viewport: { x: nx * 800, y: ny * 600, width: nw * 800, height: nh * 600 },
                  clearColor: 0x000000,
                }),
              );
            };

            app.step();

            // 1P: unclamped DPR = 2 and sceneRt (RenderTexture) is allocated for uiBackdropBlur + copyToTarget.
            render.setViews(makeSplitViews(1));
            expect(render.size.pixelRatio).toBe(2);
            expect(render.multiViewBudget.suppressBackdropBlur).toBe(false);
            stageRenderTargets.length = 0;
            render.frame(1, 1 / 60);
            expect(stageRenderTargets.some((t) => t.isRenderTexture)).toBe(true);

            // 2P: DPR clamped to 1.5 and sceneRt backdrop target suppressed.
            render.setViews(makeSplitViews(2));
            expect(render.size.pixelRatio).toBe(1.5);
            expect(render.multiViewBudget.suppressBackdropBlur).toBe(true);
            stageRenderTargets.length = 0;
            render.frame(1, 1 / 60);
            expect(stageRenderTargets.some((t) => t.isRenderTexture)).toBe(false);
            expect(stageRenderTargets.some((t) => t.canvas)).toBe(true);

            // 4P: DPR clamped to 1.25.
            render.setViews(makeSplitViews(4));
            expect(render.size.pixelRatio).toBe(1.25);

            // Returning to 1P restores unclamped DPR = 2 and re-enables sceneRt + uiBackdropBlurPipe.
            const blurPipeQualities: string[] = [];
            (fake.renderer.renderPipes as unknown as Record<string, unknown>).uiBackdropBlur = {
              setQuality(q: string) {
                blurPipeQualities.push(q);
              },
            };
            render.setViews(makeSplitViews(1));
            expect(render.size.pixelRatio).toBe(2);
            expect(render.multiViewBudget.suppressBackdropBlur).toBe(false);
            stageRenderTargets.length = 0;
            render.frame(1, 1 / 60);
            expect(stageRenderTargets.some((t) => t.isRenderTexture)).toBe(true);
            expect(blurPipeQualities.at(-1)).toBe("medium");
            expect(resizeCalls).toContain(1.5);
            expect(resizeCalls).toContain(1.25);
            expect(resizeCalls.at(-1)).toBe(2);
            wantBackdrop = false;
          }),
        ),
      );
    });
  });

  test("desktop high-tier multi-view stays completely unclamped and preserves sceneRt backdrop", async () => {
    await withHeadlessDomAdapter(async () => {
      const { platform } = createMockWebGPUPlatform({
        name: "web",
        viewport: { width: 800, height: 600 },
      });
      const fake = createMockOpenWebGPU();

      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            let render!: PixiRender;
            const app = yield* buildApp(
              createApp({ maxEntities: 16 })
                .use(transformPlugin)
                .use(assetsPlugin)
                .use(spritePlugin)
                .use(
                  makePixiRenderPlugin({
                    platform,
                    open: async () => fake.opened,
                    onCreated: (built) => {
                      render = built;
                    },
                  }),
                ),
            );
            render.addSync(() => ({
              update() {},
              needsBackdropTarget: () => true,
              dispose() {},
            }));
            render.resize(800, 600, 2);
            const layout = computeSplitScreenLayout(4, 800, 600);
            render.setViews(
              layout.viewports.map(([nx, ny, nw, nh]) =>
                view2D({
                  camera: app.world.spawn(),
                  x: 0,
                  y: 0,
                  zoom: 1,
                  rotation: 0,
                  viewport: { x: nx * 800, y: ny * 600, width: nw * 800, height: nh * 600 },
                  clearColor: 0x000000,
                }),
              ),
            );

            expect(render.quality).toBe("high");
            expect(render.size.pixelRatio).toBe(2);
            expect(render.multiViewBudget).toEqual({
              clamped: false,
              effectivePixelRatio: 2,
              maxPixelRatio: undefined,
              suppressBackdropBlur: false,
            });
          }),
        ),
      );
    });
  });

  test("explicit multiViewBudget: enabled clamps DPR and suppresses backdrop even on desktop high-tier", async () => {
    await withHeadlessDomAdapter(async () => {
      const { platform } = createMockWebGPUPlatform({
        name: "web",
        viewport: { width: 800, height: 600 },
      });
      const fake = createMockOpenWebGPU();
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            let render!: PixiRender;
            const app = yield* buildApp(
              createApp({ maxEntities: 8 })
                .use(transformPlugin)
                .use(assetsPlugin)
                .use(spritePlugin)
                .use({
                  name: "render",
                  requires: ["transform", "assets", "sprite"],
                  build(b) {
                    registerRenderComponents(b);
                    b.provide(Render, {
                      backend: "webgpu",
                      capabilities: { deterministic: true, rollback: true, presentationOnly: true },
                      layer: Layer.effect(
                        Render,
                        Effect.gen(function* () {
                          const cur = yield* CurrentApp;
                          const assets = yield* Assets;
                          render = yield* PixiRender.make(
                            cur,
                            assets,
                            platform,
                            DEFAULT_LAYERS,
                            { backend: "webgpu", multiViewBudget: "enabled" },
                            async () => fake.opened,
                          );
                          return render;
                        }),
                      ),
                    });
                  },
                }),
            );
            render.resize(800, 600, 2);
            const layout = computeSplitScreenLayout(4, 800, 600);
            render.setViews(
              layout.viewports.map(([nx, ny, nw, nh]) =>
                view2D({
                  camera: app.world.spawn(),
                  x: 0,
                  y: 0,
                  zoom: 1,
                  rotation: 0,
                  viewport: { x: nx * 800, y: ny * 600, width: nw * 800, height: nh * 600 },
                  clearColor: 0x000000,
                }),
              ),
            );
            expect(render.quality).toBe("high");
            expect(render.size.pixelRatio).toBe(1.25);
            expect(render.multiViewBudget).toEqual({
              clamped: true,
              effectivePixelRatio: 1.25,
              maxPixelRatio: 1.25,
              suppressBackdropBlur: true,
            });
          }),
        ),
      );
    });
  });

  test("PixiRender.resize() applies multi-view budget immediately from 0x0 and never corrupts unclamped DPR on invalid input", async () => {
    await withHeadlessDomAdapter(async () => {
      const { platform } = createMockWebGPUPlatform({
        name: "wechat",
        viewport: { width: 0, height: 0 },
      });
      const resizeCalls: number[] = [];
      const fake = createMockOpenWebGPU();
      const origResize = fake.renderer.resize.bind(fake.renderer);
      fake.renderer.resize = (w: number, h: number, res?: number) => {
        if (res !== undefined) resizeCalls.push(res);
        origResize(w, h, res);
      };

      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            let render!: PixiRender;
            const app = yield* buildApp(
              createApp({ maxEntities: 16 })
                .use(transformPlugin)
                .use(assetsPlugin)
                .use(spritePlugin)
                .use(
                  makePixiRenderPlugin({
                    platform,
                    open: async () => fake.opened,
                    onCreated: (built) => {
                      render = built;
                    },
                  }),
                ),
            );
            const layout = computeSplitScreenLayout(4, 800, 600);
            render.setViews(
              layout.viewports.map(([nx, ny, nw, nh]) =>
                view2D({
                  camera: app.world.spawn(),
                  x: 0,
                  y: 0,
                  zoom: 1,
                  rotation: 0,
                  viewport: { x: nx * 800, y: ny * 600, width: nw * 800, height: nh * 600 },
                  clearColor: 0x000000,
                }),
              ),
            );
            resizeCalls.length = 0;

            // Expanding from collapsed 0x0 with 4 views must clamp directly to 1.25 on first resize.
            render.resize(800, 600, 2);
            expect(render.size.pixelRatio).toBe(1.25);
            expect(resizeCalls).toEqual([1.25]);

            // Invalid resize inputs throw without poisoning unclampedPixelRatio or subsequent operations.
            expect(() => render.resize(800, 600, 0)).toThrow(/requestedPixelRatio/);
            expect(() => render.resize(800, 600, NaN)).toThrow(/requestedPixelRatio/);
            expect(() => render.resize(-10, 600, 2)).toThrow(/width/);

            expect(render.size.pixelRatio).toBe(1.25);
            render.setViews([
              view2D({
                camera: app.world.spawn(),
                x: 0,
                y: 0,
                zoom: 1,
                rotation: 0,
                viewport: { x: 0, y: 0, width: 800, height: 600 },
                clearColor: 0x000000,
              }),
            ]);
            expect(render.size.pixelRatio).toBe(2);
            app.step();
            render.frame(1, 1 / 60);
          }),
        ),
      );
    });
  });
});
