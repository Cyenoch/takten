import { describe, expect, test } from "bun:test";
import { assetsPlugin } from "@takten/assets";
import { buildApp, createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { AmbientLight2D, light2dPlugin, PointLight2D, SpriteNormal } from "@takten/light2d";
import { affine3D } from "@takten/math";
import {
  Bloom,
  buildRenderGraph,
  ColorAdjust,
  Crt,
  DEFAULT_LAYERS,
  headlessRender,
  planPost,
  Render,
  Tonemap,
  view2D,
  view3D,
  Vignette,
  type RenderFeature,
  type TransientTextureDesc,
} from "@takten/render";
import { Sprite as SpriteComp, spritePlugin } from "@takten/sprite";
import { addTransform, transformPlugin } from "@takten/transform";
import { Effect } from "effect";
import {
  Container,
  GlUboSystem,
  GpuUboSystem,
  Mesh,
  RenderTexture,
  Texture,
  type Renderer,
  type UniformGroup,
} from "pixi.js";

import {
  HalfFloatType,
  OrthographicCamera,
  Scene,
  UnsignedByteType,
  WebGLRenderTarget,
  type WebGLCubeRenderTarget,
  type WebGLRenderer,
} from "three";

import { PixiRender } from "./backend";
import { Compositor } from "./compositor";
import { DrawList } from "./drawList";
import { NormalPass } from "./normals";
import { graphAttachmentBytes, TargetPool } from "./pool";
import { PostRenderer, stageColorSpace } from "./post";
import { BLOOM_PREFILTER, stageFragment } from "./postShaders";
import { BLOOM_PREFILTER_WGSL, stageWgsl } from "./postShaders.wgsl";
import { spatialDevice } from "./three/device";
import {
  createMockOpenWebGPU,
  createMockWebGPUPlatform,
  makePixiRenderPlugin,
  withHeadlessDomAdapter,
} from "./renderTestHarness";
import { bytesPerPixel } from "./stats";

function measureTexturesBytes(textures: Iterable<RenderTexture>): number {
  const seen = new Set<object>();
  let total = 0;
  for (const tex of textures) {
    if (seen.has(tex.source)) continue;
    seen.add(tex.source);
    total += tex.source.pixelWidth * tex.source.pixelHeight * bytesPerPixel(tex.source.format);
  }
  return total;
}

describe("TargetPool physical lifetime aliasing & CanvasGroup safety", () => {
  test("aliases non-overlapping graph textures to reduce peak targetBytes by >= 25% with lighting + post + pixelGrid", () => {
    withHeadlessDomAdapter(() => {
      // Simulate lighting (2 groups + normals) + pixelGrid + multi-stage post + bloom at 640x360 Tier 2
      const graph = buildRenderGraph((builder, output) => {
        const picture = builder.createTexture("picture", {
          width: 640,
          height: 360,
          resolution: 1,
          format: "rgba16float",
          scaleMode: "linear",
        });
        const pixels = builder.createTexture("pixels", {
          width: 192,
          height: 128,
          resolution: 1,
          format: "rgba16float",
          scaleMode: "linear",
        });
        const normal0 = builder.createTexture("normal0", {
          width: 320,
          height: 180,
          resolution: 1,
          format: "rgba8unorm",
          scaleMode: "linear",
        });
        const light0 = builder.createTexture("light0", {
          width: 320,
          height: 180,
          resolution: 1,
          format: "rgba16float",
          scaleMode: "linear",
        });
        const layer1 = builder.createTexture("layer1", {
          width: 640,
          height: 360,
          resolution: 1,
          format: "rgba16float",
          scaleMode: "linear",
        });
        const light1 = builder.createTexture("light1", {
          width: 320,
          height: 180,
          resolution: 1,
          format: "rgba16float",
          scaleMode: "linear",
        });
        const bloom0 = builder.createTexture("bloom0", {
          width: 320,
          height: 180,
          resolution: 1,
          format: "rgba16float",
          scaleMode: "linear",
        });
        const bloom1 = builder.createTexture("bloom1", {
          width: 160,
          height: 90,
          resolution: 1,
          format: "rgba16float",
          scaleMode: "linear",
        });
        const post0 = builder.createTexture("post0", {
          width: 640,
          height: 360,
          resolution: 1,
          format: "rgba16float",
          scaleMode: "linear",
        });
        const post1 = builder.createTexture("post1", {
          width: 640,
          height: 360,
          resolution: 1,
          format: "rgba16float",
          scaleMode: "linear",
        });

        builder.declarePass({ name: "drawPixels", reads: [], writes: [pixels], execute: () => {} });
        builder.declarePass({
          name: "normalPass0",
          reads: [],
          writes: [normal0],
          execute: () => {},
        });
        builder.declarePass({
          name: "lightPass0",
          reads: [normal0],
          writes: [light0],
          execute: () => {},
        });
        builder.declarePass({
          name: "lightComp0",
          reads: [light0, pixels],
          writes: [pixels],
          execute: () => {},
        });
        builder.declarePass({
          name: "upscalePixels",
          reads: [pixels],
          writes: [picture],
          execute: () => {},
        });
        builder.declarePass({ name: "drawLayer1", reads: [], writes: [layer1], execute: () => {} });
        builder.declarePass({ name: "lightPass1", reads: [], writes: [light1], execute: () => {} });
        builder.declarePass({
          name: "lightComp1",
          reads: [light1, layer1],
          writes: [layer1],
          execute: () => {},
        });
        builder.declarePass({
          name: "copyLayer1",
          reads: [layer1, picture],
          writes: [picture],
          execute: () => {},
        });
        builder.declarePass({
          name: "bloomPre",
          reads: [picture],
          writes: [bloom0],
          execute: () => {},
        });
        builder.declarePass({
          name: "bloomDown1",
          reads: [bloom0],
          writes: [bloom1],
          execute: () => {},
        });
        builder.declarePass({
          name: "bloomUp1",
          reads: [bloom1, bloom0],
          writes: [bloom0],
          execute: () => {},
        });
        builder.declarePass({
          name: "postStage0",
          reads: [picture, bloom0],
          writes: [post0],
          execute: () => {},
        });
        builder.declarePass({
          name: "postStage1",
          reads: [post0],
          writes: [post1],
          execute: () => {},
        });
        builder.declarePass({
          name: "postStage2",
          reads: [post1],
          writes: [output],
          execute: () => {},
        });
      });

      const unaliasedPool = new TargetPool();
      const independentTextures = graph.textures.map((t) => unaliasedPool.get(t.debugName, t.desc));
      const independentBytes = measureTexturesBytes(independentTextures);

      const aliasedPool = new TargetPool();
      const resolved = aliasedPool.resolveGraph(graph);
      const aliasedBytes = measureTexturesBytes(
        resolved.filter((t): t is RenderTexture => t !== undefined),
      );

      expect(graphAttachmentBytes(graph)).toBe(aliasedBytes);
      const savings = (independentBytes - aliasedBytes) / independentBytes;
      expect(savings).toBeGreaterThanOrEqual(0.25);

      unaliasedPool.dispose();
      aliasedPool.dispose();
    });
  });

  test("never aliases or reallocates a CanvasGroup RT that is still actively borrowed via acquire/release", () => {
    withHeadlessDomAdapter(() => {
      const pool = new TargetPool();
      const graph = buildRenderGraph((builder, output) => {
        const pic = builder.createTexture("picture", {
          width: 128,
          height: 128,
          resolution: 1,
          format: "rgba8unorm",
        });
        builder.declarePass({ name: "world", reads: [], writes: [pic], execute: () => {} });
        builder.declarePass({ name: "post", reads: [pic], writes: [output], execute: () => {} });
      });

      const graphTextures = pool.resolveGraph(graph);
      const picTex = graphTextures[1]!;
      expect(picTex).toBeInstanceOf(RenderTexture);

      // Borrow nested CanvasGroup RTs matching the exact same spec while the graph target is live.
      const cgOuter = pool.acquire({
        width: 128,
        height: 128,
        resolution: 1,
        format: "rgba8unorm",
      });
      const cgInner = pool.acquire({
        width: 128,
        height: 128,
        resolution: 1,
        format: "rgba8unorm",
      });
      expect(cgOuter).not.toBe(picTex);
      expect(cgInner).not.toBe(picTex);
      expect(cgInner).not.toBe(cgOuter);
      expect(pool.borrowedCount).toBe(2);

      // Re-resolving graph targets while CanvasGroup borrows are active cannot steal cgOuter/cgInner.
      const graphTextures2 = pool.resolveGraph(graph);
      expect(graphTextures2[1]).toBe(picTex);
      expect(pool.borrowedCount).toBe(2);

      pool.release(cgInner);
      pool.release(cgOuter);
      expect(pool.borrowedCount).toBe(0);
      pool.dispose();
    });
  });
});

describe("Compositor RenderGraph, dead pass culling & steady-state zero recompile", () => {
  function setupCompositor(options: { halfFloat?: boolean; withLights?: boolean } = {}) {
    const app = buildTestApp(
      createApp({ maxEntities: 32 })
        .use(transformPlugin)
        .use(assetsPlugin)
        .use(spritePlugin)
        .use(light2dPlugin)
        .use(headlessRender()),
    );
    const { world } = app;
    const containers = DEFAULT_LAYERS.defs.map(() => new Container());
    const worldRoot = new Container();
    for (let i = 0; i < DEFAULT_LAYERS.defs.length; i++) {
      if (DEFAULT_LAYERS.defs[i]!.space === "world") worldRoot.addChild(containers[i]!);
    }
    const drawList = new DrawList(app, containers, DEFAULT_LAYERS.defs);
    const renderCalls: Array<{ target: unknown; clear: unknown; container: unknown }> = [];
    const fakeRenderer = {
      name: "webgl",
      view: { texture: Texture.WHITE },
      render(opts: { target?: unknown; clear?: unknown; container?: unknown }) {
        renderCalls.push({
          target: opts.target,
          clear: opts.clear,
          container: opts.container,
        });
      },
    } as unknown as Renderer;

    const features: RenderFeature[] = [];
    const compositor = new Compositor(fakeRenderer, {
      app,
      layers: DEFAULT_LAYERS,
      world: worldRoot,
      containers,
      drawList,
      textureOf: () => Texture.WHITE,
      shaderOf: () => undefined,
      halfFloat: options.halfFloat ?? true,
      antialias: false,
      features: () => features,
    });

    if (options.withLights) {
      const amb = world.spawn();
      world.add(amb, AmbientLight2D, { color: 0x444466, energy: 1 });
      const lamp = world.spawn();
      addTransform(world, lamp, { x: 100, y: 100 });
      world.add(lamp, PointLight2D, { range: 120, color: 0xffaa44 });
    }

    return { app, world, compositor, features, renderCalls, fakeRenderer };
  }

  test("culls dead feature passes, executes active hooks in order, and makes zero extra FBO switches when features are inactive", () => {
    withHeadlessDomAdapter(() => {
      const { app, world, compositor, features, renderCalls } = setupCompositor();
      const cam = world.spawn();
      const view = view2D({
        camera: cam,
        x: 0,
        y: 0,
        zoom: 1,
        rotation: 0,
        viewport: { x: 0, y: 0, width: 320, height: 180 },
        clearColor: 0x102030,
      });

      const executed: string[] = [];
      let overlayActive = false;
      // Dead feature: writes a transient texture nobody ever reads.
      features.push({
        id: "dead-feature",
        hook: "beforeWorld",
        isActive: () => true,
        record(builder) {
          const unused = builder.createTexture("unused", {
            width: 320,
            height: 180,
            resolution: 1,
            format: "rgba8unorm",
          });
          builder.declarePass({
            name: "dead-pass",
            reads: [],
            writes: [unused],
            execute: () => executed.push("dead-pass"),
          });
        },
      });
      // Toggleable overlay feature: writes to colorTarget when active.
      features.push({
        id: "active-overlay",
        hook: "afterWorld",
        isActive: () => overlayActive,
        record(builder, ctx) {
          builder.declarePass({
            name: "overlay-pass",
            reads: [ctx.colorTarget],
            writes: [ctx.colorTarget],
            execute: (passCtx) => {
              expect(passCtx.texture(ctx.colorTarget)).toBeDefined();
              executed.push("overlay-pass");
            },
          });
        },
      });

      // Remove lights plugin effect if no lights spawned -> zero post, zero lights, overlay inactive.
      app.step();
      compositor.update(1, "high");
      renderCalls.length = 0;
      compositor.draw(view, { target: Texture.WHITE, clear: [0, 0, 0, 1], pixelRatio: 1 });

      // Dead pass was culled & inactive feature skipped -> only 1 draw directly to Texture.WHITE (zero extra FBO switches)!
      expect(executed).toEqual([]);
      expect(renderCalls).toHaveLength(1);
      expect(renderCalls[0]!.target).toBe(Texture.WHITE);
      expect(compositor.compileCount).toBe(1);
      expect(compositor.lastGraph?.culledPassCount).toBeGreaterThanOrEqual(1);
      expect(compositor.lastGraph?.textures).toHaveLength(0);

      // Steady-state next frame -> zero recompiles.
      compositor.draw(view, { target: Texture.WHITE, clear: [0, 0, 0, 1], pixelRatio: 1 });
      expect(compositor.compileCount).toBe(1);

      // Activating feature triggers recompile and executes overlay pass, still culling dead pass.
      overlayActive = true;
      compositor.draw(view, { target: Texture.WHITE, clear: [0, 0, 0, 1], pixelRatio: 1 });
      expect(compositor.compileCount).toBe(2);
      expect(executed).toEqual(["overlay-pass"]);

      compositor.dispose();
    });
  });

  test("reuses compiled RenderGraph with zero recompiles across steady-state frames even with lights and post effects", () => {
    withHeadlessDomAdapter(() => {
      const { app, world, compositor } = setupCompositor({ withLights: true });
      const cam = world.spawn();
      world.add(cam, Bloom, { intensity: 1.5 });
      world.add(cam, ColorAdjust, { tonemap: Tonemap.AgX, exposure: 0.5 });
      world.add(cam, Crt, { scanlines: 0.2 });

      const view = view2D({
        camera: cam,
        x: 0,
        y: 0,
        zoom: 1,
        rotation: 0,
        viewport: { x: 320, height: 180, width: 320, y: 0 },
        clearColor: 0x000000,
      });

      app.step();
      compositor.update(1, "high");
      compositor.draw(view, { target: Texture.WHITE, clear: [0, 0, 0, 1], pixelRatio: 1 });
      const firstCount = compositor.compileCount;
      expect(firstCount).toBe(1);

      // Mutate uniform values (Bloom intensity / ColorAdjust exposure) without changing topology -> 0 recompiles!
      for (let f = 0; f < 5; f++) {
        world.setField(cam, Bloom, "intensity", 1.0 + f * 0.1);
        world.setField(cam, ColorAdjust, "exposure", f * 0.2);
        app.step();
        compositor.update(1, "high");
        compositor.draw(view, { target: Texture.WHITE, clear: [0, 0, 0, 1], pixelRatio: 1 });
      }
      expect(compositor.compileCount).toBe(firstCount);

      // Changing quality tier alters topology -> recompiles once.
      compositor.update(1, "low");
      compositor.draw(view, { target: Texture.WHITE, clear: [0, 0, 0, 1], pixelRatio: 1 });
      expect(compositor.compileCount).toBe(firstCount + 1);

      compositor.dispose();
    });
  });

  test("MF-5: NormalPass skips normalTarget completely when SpriteNormal entities exist only on unlit or hidden layers", () => {
    withHeadlessDomAdapter(() => {
      const { app, world, compositor, renderCalls } = setupCompositor({ withLights: true });

      // Put a SpriteNormal entity on layer 3 (layer 0 light pass never renders layer 3).
      const normalOwner = world.spawn();
      addTransform(world, normalOwner, { x: 100, y: 100 });
      world.add(normalOwner, SpriteComp, { texture: 1, layer: 3 });
      world.add(normalOwner, SpriteNormal, { texture: 2, strength: 1, specular: 0.5 });

      const cam = world.spawn();
      const view = view2D({
        camera: cam,
        x: 0,
        y: 0,
        zoom: 1,
        rotation: 0,
        viewport: { x: 0, y: 0, width: 320, height: 180 },
        clearColor: 0,
      });

      app.step();
      compositor.update(1, "high");
      renderCalls.length = 0;
      compositor.draw(view, { target: Texture.WHITE, clear: [0, 0, 0, 1], pixelRatio: 1 });

      // Without drawn normal-mapped sprites in layer 0, normal pass must be culled:
      // only world -> lightDraw -> lightComposite execute (3 calls, 0 normal clear [0.5, 0.5, 0, 1]).
      expect(
        new NormalPass(app.world, () => Texture.WHITE, compositor["options"].drawList).hasNormals([
          0,
        ]),
      ).toBe(false);
      expect(renderCalls).toHaveLength(3);
      compositor.dispose();
    });
  });

  test("MF-7: steady-state FeatureRecordContext reflects live view changes and same-id addFeature replacement recompiles", () => {
    withHeadlessDomAdapter(() => {
      const app = buildTestApp(
        createApp({ maxEntities: 16 })
          .use(transformPlugin)
          .use(assetsPlugin)
          .use(spritePlugin)
          .use(headlessRender()),
      );
      const { world } = app;
      const containers = DEFAULT_LAYERS.defs.map(() => new Container());
      const worldRoot = new Container();
      const drawList = new DrawList(app, containers, DEFAULT_LAYERS.defs);
      const render = app.get(Render);
      let currentFeatures: RenderFeature[] = [];
      let fVersion = 0;
      const fakeRenderer = {
        name: "webgl",
        view: { texture: Texture.WHITE },
        render() {},
      } as unknown as Renderer;

      const compositor = new Compositor(fakeRenderer, {
        app,
        layers: DEFAULT_LAYERS,
        world: worldRoot,
        containers,
        drawList,
        textureOf: () => Texture.WHITE,
        shaderOf: () => undefined,
        halfFloat: true,
        antialias: false,
        features: () => currentFeatures,
        featureVersion: () => fVersion,
      } as never);

      const observedWidths: number[] = [];
      const executedTags: string[] = [];
      const makeFeature = (tag: string): RenderFeature => ({
        id: "dynamic-hud",
        hook: "afterWorld",
        isActive: () => true,
        record(builder, ctx) {
          builder.declarePass({
            name: `hud-${tag}`,
            reads: [ctx.colorTarget],
            writes: [ctx.colorTarget],
            execute: () => {
              observedWidths.push(ctx.width);
              executedTags.push(tag);
            },
          });
        },
      });

      render.addFeature(makeFeature("v1"));
      currentFeatures = [makeFeature("v1")];
      fVersion++;

      const cam = world.spawn();
      const viewA = view2D({
        camera: cam,
        x: 0,
        y: 0,
        zoom: 1,
        rotation: 0,
        viewport: { x: 0, y: 0, width: 320, height: 180 },
        clearColor: 0,
      });
      const viewB = view2D({
        camera: cam,
        x: 0,
        y: 0,
        zoom: 1,
        rotation: 0,
        viewport: { x: 0, y: 0, width: 640, height: 360 },
        clearColor: 0,
      });

      app.step();
      compositor.update(1, "high");
      compositor.draw(viewA, { target: Texture.WHITE, clear: [0, 0, 0, 1], pixelRatio: 1 });
      compositor.draw(viewB, { target: Texture.WHITE, clear: [0, 0, 0, 1], pixelRatio: 1 });
      // Steady-state cache hit for same (target, cam) still observes live viewB width!
      expect(observedWidths).toEqual([320, 640]);

      // Replace same-id feature -> bumps render.featureVersion & recompiles graph with v2!
      const prevVersion = render.featureVersion;
      render.addFeature(makeFeature("v2"));
      expect(render.featureVersion).toBeGreaterThan(prevVersion);
      currentFeatures = [makeFeature("v2")];
      fVersion++;
      compositor.draw(viewB, { target: Texture.WHITE, clear: [0, 0, 0, 1], pixelRatio: 1 });
      expect(executedTags.at(-1)).toBe("v2");
      compositor.dispose();
    });
  });

  test("SF-1 & SF-4: alternating multi-view draw keeps zero recompiles and endFrame prunes idle views", () => {
    withHeadlessDomAdapter(() => {
      const { app, world, compositor } = setupCompositor();
      const camA = world.spawn();
      const camB = world.spawn();
      const viewA = view2D({
        camera: camA,
        x: 0,
        y: 0,
        zoom: 1,
        rotation: 0,
        viewport: { x: 0, y: 0, width: 320, height: 180 },
        clearColor: 0,
      });
      const viewB = view2D({
        camera: camB,
        x: 0,
        y: 0,
        zoom: 1,
        rotation: 0,
        viewport: { x: 320, y: 0, width: 320, height: 180 },
        clearColor: 0,
      });

      app.step();
      compositor.update(1, "high");
      compositor.draw(viewA, { target: Texture.WHITE, clear: [0, 0, 0, 1], pixelRatio: 1 });
      compositor.draw(viewB, { target: Texture.WHITE, clear: [0, 0, 0, 1], pixelRatio: 1 });
      compositor.endFrame();
      expect(compositor.compileCount).toBe(2);

      // Moving viewA viewport x/y while alternating viewA/viewB triggers ZERO recompiles!
      const movedViewA = view2D({
        camera: camA,
        x: 0,
        y: 0,
        zoom: 1,
        rotation: 0,
        viewport: { x: 16, y: 8, width: 320, height: 180 },
        clearColor: 0,
      });
      for (let f = 0; f < 4; f++) {
        compositor.draw(movedViewA, { target: Texture.WHITE, clear: [0, 0, 0, 1], pixelRatio: 1 });
        compositor.draw(viewB, { target: Texture.WHITE, clear: [0, 0, 0, 1], pixelRatio: 1 });
        compositor.endFrame();
      }
      expect(compositor.compileCount).toBe(2);

      // If viewB stops drawing for > 60 frames, endFrame() prunes its idle ViewPlan; drawing it again recompiles.
      for (let f = 0; f < 65; f++) {
        compositor.draw(movedViewA, { target: Texture.WHITE, clear: [0, 0, 0, 1], pixelRatio: 1 });
        compositor.endFrame();
      }
      compositor.draw(viewB, { target: Texture.WHITE, clear: [0, 0, 0, 1], pixelRatio: 1 });
      expect(compositor.compileCount).toBe(3);
      compositor.dispose();
    });
  });

  test("PixiRender addFeature/removeFeature invokes afterUI hook after stage UI render", async () => {
    await withHeadlessDomAdapter(async () => {
      const { platform } = createMockWebGPUPlatform({ viewport: { width: 128, height: 128 } });
      const events: string[] = [];
      const fake = createMockOpenWebGPU({
        uid: 99,
        render: (opts) => events.push(`render:${opts.container?.label || "stage"}`),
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
                    requires: ["transform", "assets", "sprite"],
                    open: async () => fake.opened,
                    onCreated: (built) => {
                      render = built;
                    },
                  }),
                ),
            );
            const remove = render.addFeature({
              id: "ui-hud-post",
              hook: "afterUI",
              isActive: () => true,
              record(builder, ctx) {
                builder.declarePass({
                  name: "after-ui-pass",
                  reads: [ctx.outputTarget],
                  writes: [ctx.outputTarget],
                  execute: () => events.push("feature:afterUI"),
                });
              },
            });
            app.step();
            render.frame(1, 1 / 60);
            expect(events).toContain("render:stage");
            expect(events.indexOf("feature:afterUI")).toBeGreaterThan(
              events.indexOf("render:stage"),
            );

            events.length = 0;
            remove();
            render.frame(1, 1 / 60);
            expect(events).not.toContain("feature:afterUI");
          }),
        ),
      );
    });
  });
});

describe("Quality Tiers 0/1/2 & Linear HDR + AgX", () => {
  test("Tier 0 forces rgba8unorm for light and bloom even when halfFloat is true, and enables ±0.5/255 dither", () => {
    withHeadlessDomAdapter(() => {
      const app = buildTestApp(
        createApp({ maxEntities: 16 })
          .use(transformPlugin)
          .use(assetsPlugin)
          .use(spritePlugin)
          .use(light2dPlugin)
          .use(headlessRender()),
      );
      const { world } = app;
      const containers = DEFAULT_LAYERS.defs.map(() => new Container());
      const worldRoot = new Container();
      for (let i = 0; i < DEFAULT_LAYERS.defs.length; i++) {
        if (DEFAULT_LAYERS.defs[i]!.space === "world") worldRoot.addChild(containers[i]!);
      }
      const drawList = new DrawList(app, containers, DEFAULT_LAYERS.defs);
      const renderedUniforms: Array<{ uDither?: number; uInputMode?: number; format?: string }> =
        [];
      const fakeRenderer = {
        name: "webgl",
        view: { texture: Texture.WHITE },
        render(opts: { container?: { children: Mesh[] }; target?: Texture }) {
          const mesh = opts.container?.children?.[0];
          const passValues = mesh?.shader?.resources?.passValues as UniformGroup | undefined;
          renderedUniforms.push({
            uDither: passValues?.uniforms?.uDither as number | undefined,
            uInputMode: passValues?.uniforms?.uInputMode as number | undefined,
            format: opts.target?.source?.format,
          });
        },
      } as unknown as Renderer;

      const compositor = new Compositor(fakeRenderer, {
        app,
        layers: DEFAULT_LAYERS,
        world: worldRoot,
        containers,
        drawList,
        textureOf: () => Texture.WHITE,
        shaderOf: () => undefined,
        halfFloat: true,
        antialias: false,
      });

      const amb = world.spawn();
      world.add(amb, AmbientLight2D, { color: 0x334455, energy: 1 });
      const lamp = world.spawn();
      addTransform(world, lamp, { x: 50, y: 50 });
      world.add(lamp, PointLight2D, { range: 100, color: 0xffffff });

      const cam = world.spawn();
      world.add(cam, Bloom, { intensity: 1.0 });
      world.add(cam, Vignette, { strength: 0.3 });

      const view = view2D({
        camera: cam,
        x: 0,
        y: 0,
        zoom: 1,
        rotation: 0,
        viewport: { x: 0, y: 0, width: 640, height: 360 },
        clearColor: 0,
      });

      app.step();
      compositor.update(1, "low");
      compositor.draw(view, { target: Texture.WHITE, clear: [0, 0, 0, 1], pixelRatio: 1 });

      // All transient targets in Tier 0 must be rgba8unorm even with halfFloat: true.
      expect(compositor.lastGraph?.textures.every((t) => t.desc.format === "rgba8unorm")).toBe(
        true,
      );
      // Both light composite and post output receive 1/255 dithering.
      expect(
        renderedUniforms.some(
          (u) => u.uDither !== undefined && Math.abs(u.uDither - 1 / 255) < 1e-6,
        ),
      ).toBe(true);

      // Tier 1 medium uses rgba16float for light & bloom when halfFloat is true (4 bloom levels).
      renderedUniforms.length = 0;
      compositor.update(1, "medium");
      compositor.draw(view, { target: Texture.WHITE, clear: [0, 0, 0, 1], pixelRatio: 1 });
      const bloomTexturesMed = compositor.lastGraph!.textures.filter((t) =>
        t.debugName.startsWith("bloom"),
      );
      expect(bloomTexturesMed).toHaveLength(4);
      expect(bloomTexturesMed.every((t) => t.desc.format === "rgba16float")).toBe(true);
      expect(
        compositor.lastGraph!.textures.find((t) => t.debugName.startsWith("light"))?.desc.format,
      ).toBe("rgba16float");

      // Tier 2 high sets uInputMode = 1 on Stage 0 bloom prefilter and uses 6-level rgba16float bloom.
      renderedUniforms.length = 0;
      compositor.update(1, "high");
      compositor.draw(view, { target: Texture.WHITE, clear: [0, 0, 0, 1], pixelRatio: 1 });
      const bloomTexturesHigh = compositor.lastGraph!.textures.filter((t) =>
        t.debugName.startsWith("bloom"),
      );
      expect(bloomTexturesHigh).toHaveLength(6);
      expect(bloomTexturesHigh.every((t) => t.desc.format === "rgba16float")).toBe(true);
      expect(renderedUniforms.some((u) => u.uInputMode === 1)).toBe(true);
      expect(renderedUniforms.some((u) => u.uDither === 0)).toBe(true);

      compositor.dispose();
    });
  });

  test("Tier 2 linear HDR pipeline decodes sRGB->Linear once, skips redundant pow(2.2) in ColorAdjust, and encodes Linear->sRGB once", () => {
    const stages = planPost([
      {
        kind: "bloom",
        threshold: 0.8,
        knee: 0.2,
        intensity: 1.2,
        spread: 0.6,
        tint: 0xffffff,
        enabled: true,
        order: 20,
        minQuality: 0,
      },
      {
        kind: "color",
        exposure: 1,
        contrast: 1,
        saturation: 1,
        tint: 0xffffff,
        tonemap: Tonemap.AgX,
        lut: 0,
        lutStrength: 1,
        enabled: true,
        order: 30,
        minQuality: 0,
      },
      {
        kind: "crt",
        curvature: 0.1,
        scanlines: 0.2,
        lineSize: 3,
        mask: 0.1,
        enabled: true,
        order: 50,
        minQuality: 0,
      },
    ]);
    expect(stages).toHaveLength(2);

    const stage0Gl = stageFragment(
      stages[0]!.reader?.kind,
      stages[0]!.colors.map((c) => c.kind),
      undefined,
      "hdr-in",
    );
    const stage1Gl = stageFragment(
      stages[1]!.reader?.kind,
      stages[1]!.colors.map((c) => c.kind),
      undefined,
      "hdr-out",
    );
    const stageSingleGl = stageFragment("bloom", ["color"], undefined, "hdr-io");

    // Precision header check
    const startRe = /^(#version 300 es\n)?precision highp float;/;
    expect(stage0Gl).toMatch(startRe);
    expect(stage1Gl).toMatch(startRe);
    expect(stageSingleGl).toMatch(startRe);

    // Stage 0 ("hdr-in"): decodes sRGB->Linear in source(), does NOT re-apply pow(2.2) before tonemaps inside color(), does NOT encode 1/2.2 at exit.
    expect(stage0Gl).toContain("pow(max(s.rgb / a, 0.0), vec3(2.2))");
    expect(stage0Gl).not.toContain("pow(max(rgb, 0.0), vec3(1.0 / 2.2))");
    // In linear mode, Reinhard/ACES/Filmic inside color() must NOT apply pow(c, 2.2) on c!
    expect(stage0Gl).not.toContain("c = pow(max(c, 0.0), vec3(2.2));");

    // Stage 1 ("hdr-out"): does NOT decode input again, encodes Linear->sRGB once at output.
    expect(stage1Gl).not.toContain("pow(max(s.rgb / a, 0.0), vec3(2.2))");
    expect(stage1Gl).toContain("pow(max(rgb, 0.0), vec3(1.0 / 2.2))");

    // Single stage ("hdr-io"): decodes once at source(), encodes once at exit.
    expect(stageSingleGl).toContain("pow(max(s.rgb / a, 0.0), vec3(2.2))");
    expect(stageSingleGl).toContain("pow(max(rgb, 0.0), vec3(1.0 / 2.2))");

    // WGSL parity check
    const stage0Wgsl = stageWgsl(
      stages[0]!.reader?.kind,
      stages[0]!.colors.map((c) => c.kind),
      undefined,
      "hdr-in",
    );
    const stage1Wgsl = stageWgsl(
      stages[1]!.reader?.kind,
      stages[1]!.colors.map((c) => c.kind),
      undefined,
      "hdr-out",
    );
    expect(stage0Wgsl).toContain("pow(max(s.rgb / a, vec3<f32>(0.0)), vec3<f32>(2.2))");
    expect(stage0Wgsl).not.toContain("pow(max(rgb, vec3<f32>(0.0)), vec3<f32>(1.0 / 2.2))");
    expect(stage1Wgsl).toContain("pow(max(rgb, vec3<f32>(0.0)), vec3<f32>(1.0 / 2.2))");

    // Verify PostRenderer UBO layout matches bit-for-bit across GL and GPU UboSystems in Tier 2.
    withHeadlessDomAdapter(() => {
      const pool = new TargetPool();
      const glUbo = new GlUboSystem();
      const gpuUbo = new GpuUboSystem();
      const groups: UniformGroup[] = [];
      const fakeRenderer = {
        render({ container }: { container: { children: Mesh[] } }) {
          const g = container.children[0]?.shader?.resources?.passValues as
            UniformGroup | undefined;
          if (g) groups.push(g);
        },
      } as unknown as Renderer;
      const post = new PostRenderer(
        pool,
        () => Texture.WHITE,
        () => undefined,
        true,
      );
      post.run(fakeRenderer, stages, Texture.WHITE, Texture.WHITE, {
        width: 320,
        height: 180,
        pixelRatio: 1,
        time: 1,
        tier: "high",
      });
      expect(groups.length).toBeGreaterThanOrEqual(2);
      for (const g of groups) {
        const glData = glUbo.getUniformGroupData(g);
        const gpuData = gpuUbo.getUniformGroupData(g);
        expect(glData.layout.size).toBe(gpuData.layout.size);
        expect(glData.layout.uboElements.map((e) => [e.data.name, e.offset, e.size])).toEqual(
          gpuData.layout.uboElements.map((e) => [e.data.name, e.offset, e.size]),
        );
      }
      post.dispose();
      pool.dispose();
    });
  });

  test("SF-2: linear contrast pivot matches pow(0.5, 2.2), bloom prefilter un-premultiplies sRGB->Linear and preserves 64.0 HDR range, and LDR dither clamps", () => {
    const colorGl = stageFragment(undefined, ["color"], undefined, "hdr-io");
    const colorWgslSrc = stageWgsl(undefined, ["color"], undefined, "hdr-io");
    expect(colorGl).not.toContain("c = (c - 0.5) * uContrast + 0.5;");
    expect(colorWgslSrc).not.toContain("c = (c - 0.5) * u.uContrast + 0.5;");

    // LDR dither clamps output to [0, 1]
    const ditherGl = stageFragment(undefined, [], undefined, "ldr");
    const ditherWgslSrc = stageWgsl(undefined, [], undefined, "ldr");
    expect(ditherGl).toContain("clamp(rgb +");
    expect(ditherWgslSrc).toContain("clamp(rgb +");

    // Bloom prefilter GLSL & WGSL: premultiplied sRGB decode + 64.0 HDR ceiling (including already-linear Tier 2 inputs)
    expect(BLOOM_PREFILTER).toMatch(/^(#version 300 es\n)?precision highp float;/);
    expect(BLOOM_PREFILTER).toContain("pow(max(s.rgb / a, 0.0), vec3(2.2)) * s.a");
    expect(BLOOM_PREFILTER).toContain("64.0");
    expect(BLOOM_PREFILTER_WGSL).toContain(
      "pow(max(s.rgb / a, vec3<f32>(0.0)), vec3<f32>(2.2)) * s.a",
    );
    expect(BLOOM_PREFILTER_WGSL).toContain("64.0");
  });
});

test("attachment interpretation, samples, levels and layers partition pooled storage", () => {
  const pool = new TargetPool();
  const base: TransientTextureDesc = { width: 16, height: 16, resolution: 1, format: "rgba8unorm" };
  function target(desc: Partial<TransientTextureDesc>) {
    const graph = buildRenderGraph((builder, output) => {
      const id = builder.createTexture("view", { ...base, ...desc });
      builder.declarePass({ name: "produce", reads: [], writes: [id], execute() {} });
      builder.declarePass({ name: "read", reads: [id], writes: [output], execute() {} });
    });
    return pool.resolveGraph(graph)[1]!;
  }
  const root = target({});
  expect(target({ usage: ["sample", "attachment"], samples: 1 })).toBe(root);
  const different = [
    root,
    target({ samples: 4 }),
    target({ encoding: "linear" }),
    target({ alpha: "straight" }),
    target({ mipLevelCount: 2 }),
    target({ usage: ["attachment", "copySrc"] }),
    target({ arrayLayerCount: 6, viewDimension: "cube" }),
  ];
  expect(new Set(different).size).toBe(different.length);
  expect(different[4]!.source.mipLevelCount).toBe(2);
  expect(different[6]!.source.viewDimension).toBe("cube");
  pool.dispose();
  expect(different.every((texture) => texture.destroyed)).toBe(true);
});

describe("Spatial Linear HDR -> Pixi Post-FX Contract (world3D -> Bloom -> ColorAdjust)", () => {
  test("preserves HalfFloatType linear HDR > 1.0 radiance into Bloom/ColorAdjust on Tier 2 and falls back to RGBA8 LDR on low tier or no-post", () => {
    withHeadlessDomAdapter(() => {
      // 1. spatialDevice allocates HalfFloatType display when linearOutput && profile.linearHdr, and UnsignedByteType otherwise.
      const encodeCalls: Array<{ linearOutput?: boolean; filmic: boolean; exposure: number }> = [];
      const publishedDisplayTypes: number[] = [];
      const fakeRenderer = {
        name: "webgl",
        view: { texture: Texture.WHITE },
        render() {},
      } as unknown as Renderer;
      const fakeThree = {
        setClearColor() {},
        render() {},
      } as unknown as WebGLRenderer;

      const dev = spatialDevice<WebGLRenderTarget, WebGLCubeRenderTarget>({
        available: true,
        renderer: fakeThree,
        pixi: fakeRenderer,
        Target: WebGLRenderTarget,
        createSurface() {
          throw new Error("unexpected spatial prepass");
        },
        createSnapshot() {
          throw new Error("unexpected spatial snapshot");
        },
        createProgram: (() => ({})) as never,
        createFilter: (() => ({ fromEquirectangular: () => ({}), dispose() {} })) as never,
        caps: () => ({
          mobile: false,
          reversedDepth: false,
          halfFloatTargets: true,
          maxAnisotropy: 16,
          limits: { maxTextureDimension2D: 8192, maxTextureArrayLayers: 256 },
        }),
        samples: 0,
        beginFrame() {},
        enter() {},
        leave() {},
        bind() {},
        publish(target) {
          publishedDisplayTypes.push(target.texture.type);
          return { texture: Texture.WHITE, update() {}, dispose() {} };
        },
        borrow: () => ({}) as WebGLTexture,
        bindSampler: () => ({ dispose() {} }),
        decode() {},
        encode(_source, opts) {
          encodeCalls.push({
            linearOutput: opts.linearOutput,
            filmic: opts.filmic,
            exposure: opts.exposure,
          });
        },
        dispose() {},
      });

      const scene = new Scene();
      const cam3d = new OrthographicCamera(-1, 1, 1, -1, 0.1, 10);
      const keyHdr = {};
      const keyLdr = {};

      dev.beginFrame(0, "high");
      dev.draw(scene, cam3d, keyHdr, 64, 64, {
        quality: "high",
        clearColor: 0,
        clearAlpha: 1,
        exposure: 1,
        filmic: false,
        linearOutput: true,
      });
      expect(publishedDisplayTypes.at(-1)).toBe(HalfFloatType);
      expect(encodeCalls.at(-1)).toEqual({ linearOutput: true, filmic: false, exposure: 1 });
      // HalfFloat display doubles display byte cost relative to RGBA8.
      const infoHdr = dev.viewTargetInfo!(keyHdr)!;
      expect(infoHdr.hdr).toBe(true);

      // No-post camera (linearOutput: false) falls back to UnsignedByteType display even on Tier 2.
      dev.draw(scene, cam3d, keyLdr, 64, 64, {
        quality: "high",
        clearColor: 0,
        clearAlpha: 1,
        exposure: 1,
        filmic: false,
        linearOutput: false,
      });
      expect(publishedDisplayTypes.at(-1)).toBe(UnsignedByteType);
      expect(encodeCalls.at(-1)).toEqual({ linearOutput: false, filmic: false, exposure: 1 });
      const infoLdr = dev.viewTargetInfo!(keyLdr)!;
      expect(infoHdr.bytes - infoLdr.bytes).toBe(64 * 64 * 4);

      // Low-tier camera ignores linearOutput and allocates UnsignedByteType display.
      const keyLow = {};
      dev.beginFrame(0, "low");
      dev.draw(scene, cam3d, keyLow, 64, 64, {
        quality: "low",
        clearColor: 0,
        clearAlpha: 1,
        exposure: 1,
        filmic: false,
        linearOutput: true,
      });
      expect(publishedDisplayTypes.at(-1)).toBe(UnsignedByteType);
      dev.dispose();

      // 2. Compositor View3D -> Bloom -> ColorAdjust uses linearHdr=true, uInputMode=2 (no pow(2.2)), and single output encode.
      const app = buildTestApp(
        createApp({ maxEntities: 16 })
          .use(transformPlugin)
          .use(assetsPlugin)
          .use(spritePlugin)
          .use(headlessRender()),
      );
      const { world } = app;
      const containers = DEFAULT_LAYERS.defs.map(() => new Container());
      const worldRoot = new Container();
      const drawList = new DrawList(app, containers, DEFAULT_LAYERS.defs);
      const spatialCalls: Array<{ linearHdr?: boolean; format: string; antialias: boolean }> = [];
      const features: RenderFeature[] = [];
      const postPasses: Array<{ uInputMode?: number }> = [];

      const compositorRenderer = {
        name: "webgl",
        view: { texture: Texture.WHITE },
        render(opts: { container?: { children: Mesh[] }; target?: Texture }) {
          const mesh = opts.container?.children?.[0];
          const pv = mesh?.shader?.resources?.passValues as UniformGroup | undefined;
          if (pv?.uniforms?.uInputMode !== undefined) {
            postPasses.push({ uInputMode: pv.uniforms.uInputMode as number });
          }
        },
      } as unknown as Renderer;

      const compositor = new Compositor(compositorRenderer, {
        app,
        layers: DEFAULT_LAYERS,
        world: worldRoot,
        containers,
        drawList,
        textureOf: () => Texture.WHITE,
        shaderOf: () => undefined,
        halfFloat: true,
        antialias: true,
        features: () => features,
        drawSpatial: (_v, _out, target, linearHdr) => {
          spatialCalls.push({
            linearHdr,
            format: target.source.format,
            antialias: target.source.antialias,
          });
        },
      });

      const camEntity = world.spawn();
      world.add(camEntity, Bloom, { threshold: 0.92, knee: 0.45, intensity: 0.42, spread: 0.65 });
      world.add(camEntity, ColorAdjust, { tonemap: Tonemap.AgX, exposure: 0.05 });
      const v3d = view3D({
        camera: camEntity,
        viewport: { x: 0, y: 0, width: 320, height: 180 },
        clearColor: 0x0b1520,
        pose: affine3D.identity(),
        projection: { kind: "perspective", fovY: Math.PI / 3, near: 0.1, far: 100 },
      });

      app.step();
      compositor.update(1, "high");
      compositor.draw(v3d, { target: Texture.WHITE, clear: [0, 0, 0, 1], pixelRatio: 1 });

      expect(spatialCalls.at(-1)).toEqual({
        linearHdr: true,
        format: "rgba16float",
        antialias: false,
      });
      features.push({
        id: "geometry",
        hook: "afterOpaque",
        isActive: () => true,
        record(builder, ctx) {
          builder.declarePass({
            name: "geometry",
            reads: [ctx.colorTarget],
            writes: [ctx.colorTarget],
            execute() {},
          });
        },
      });
      compositor.draw(v3d, { target: Texture.WHITE, clear: [0, 0, 0, 1], pixelRatio: 1 });
      expect(spatialCalls.at(-1)?.antialias).toBe(true);
      features.length = 0;
      // Bloom prefilter MUST run with uInputMode = 2 (already linear HDR, no pow(2.2) decode!).
      expect(postPasses.some((p) => p.uInputMode === 2)).toBe(true);
      expect(postPasses.some((p) => p.uInputMode === 1)).toBe(false);

      // Single merged stage (Bloom + ColorAdjust) on 3D linear HDR runs "hdr-out": NO input pow(2.2), single output pow(1/2.2), and bloom alpha clamped to <= 1.0.
      expect(stageColorSpace(true, 0, 1, true)).toBe("hdr-out");
      const mergedGl = stageFragment("bloom", ["color"], undefined, "hdr-out");
      const mergedWgsl = stageWgsl("bloom", ["color"], undefined, "hdr-out");
      expect(mergedGl).not.toContain("pow(max(s.rgb / a, 0.0), vec3(2.2))");
      expect(mergedGl).toContain("pow(max(rgb, 0.0), vec3(1.0 / 2.2))");
      expect(mergedGl).toContain("min(max(c.a, max(glow.r, max(glow.g, glow.b))), 1.0)");
      expect(mergedWgsl).not.toContain("pow(max(s.rgb / a, vec3<f32>(0.0)), vec3<f32>(2.2))");
      expect(mergedWgsl).toContain("pow(max(rgb, vec3<f32>(0.0)), vec3<f32>(1.0 / 2.2))");
      expect(mergedWgsl).toContain("min(max(c.a, max(glow.r, max(glow.g, glow.b))), 1.0)");
      expect(stageFragment("bloom", ["color"], undefined, "ldr")).toContain(
        "min(max(c.a, max(glow.r, max(glow.g, glow.b))), 1.0)",
      );
      expect(stageWgsl("bloom", ["color"], undefined, "ldr")).toContain(
        "min(max(c.a, max(glow.r, max(glow.g, glow.b))), 1.0)",
      );

      // Multi-stage (Bloom+ColorAdjust + Crt) runs stage 0 as "hdr-mid" and stage 1 as "hdr-out".
      expect(stageColorSpace(true, 0, 2, true)).toBe("hdr-mid");
      expect(stageColorSpace(true, 1, 2, true)).toBe("hdr-out");

      // Low tier falls back to linearHdr = false and uInputMode = 0.
      postPasses.length = 0;
      compositor.update(1, "low");
      compositor.draw(v3d, { target: Texture.WHITE, clear: [0, 0, 0, 1], pixelRatio: 1 });
      expect(spatialCalls.at(-1)?.linearHdr).toBe(false);
      expect(postPasses.some((p) => p.uInputMode === 0)).toBe(true);

      // Camera without post passes receives linearHdr = false even on high tier.
      const plainCam = world.spawn();
      const plainView = view3D({
        camera: plainCam,
        viewport: { x: 0, y: 0, width: 320, height: 180 },
        clearColor: 0,
        pose: affine3D.identity(),
        projection: { kind: "perspective", fovY: Math.PI / 3, near: 0.1, far: 100 },
      });
      compositor.update(1, "high");
      compositor.draw(plainView, { target: Texture.WHITE, clear: [0, 0, 0, 1], pixelRatio: 1 });
      expect(spatialCalls.at(-1)).toEqual({
        linearHdr: false,
        format: Texture.WHITE.source.format,
        antialias: Texture.WHITE.source.antialias,
      });

      compositor.dispose();
    });
  });
});
