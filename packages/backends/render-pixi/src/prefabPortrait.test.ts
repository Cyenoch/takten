import { describe, expect, test } from "bun:test";
import { Assets, assetsPlugin } from "@takten/assets";
import { buildApp, createApp, type Plugin } from "@takten/core";
import { defineBlueprint, entry } from "@takten/ecs";
import { DEFAULT_LAYERS, Material, registerRenderComponents } from "@takten/render";
import {
  ComponentRegistry,
  compilePrefab,
  parseDocument,
  type CompiledPrefab,
  type DocumentSet,
} from "@takten/scene";
import { shapesPlugin } from "@takten/shapes";
import { authoring as shapesAuthoring } from "@takten/shapes/authoring";
import { NineSlice, Sprite, SpriteOutline, spritePlugin } from "@takten/sprite";
import { authoring as spriteAuthoring } from "@takten/sprite/authoring";
import { Inherit2D, Transform2D, transformPlugin } from "@takten/transform";
import { authoring as transformAuthoring } from "@takten/transform/authoring";
import { textPlugin } from "@takten/text";
import { Image, UiApi, uiPlugin, type UiNode } from "@takten/ui";
import { Effect, Exit, Scope } from "effect";
import { Container, ImageSource, Rectangle, Texture, type Renderer } from "pixi.js";

import { PixiRender } from "./backend";
import {
  createPrefabPortraitSource,
  isPortraitTextureHandle,
  PrefabPortraitCache,
  PrefabPortraitNotReadyError,
  renderPrefabPortrait,
} from "./prefabPortrait";
import {
  createMockOpenWebGPU,
  createMockWebGPUPlatform,
  makePixiRenderPlugin,
  withHeadlessDomAdapter,
} from "./renderTestHarness";
import { pixiText } from "./text";
import { pixiUi } from "./ui";
import { createMockCanvas } from "./uiTestHarness";

const renderComponentsPlugin: Plugin = {
  name: "render-components",
  build(b) {
    registerRenderComponents(b);
  },
};

function makeTexture(width: number, height: number): Texture {
  return new Texture({
    source: new ImageSource({
      resource: { width, height } as HTMLImageElement,
      autoGenerateMipmaps: false,
    }),
    frame: new Rectangle(0, 0, width, height),
  });
}

function makeTrimmedTexture(
  origWidth: number,
  origHeight: number,
  trimX: number,
  trimY: number,
  trimWidth: number,
  trimHeight: number,
): Texture {
  return new Texture({
    source: new ImageSource({
      resource: { width: 128, height: 128 } as HTMLImageElement,
      autoGenerateMipmaps: false,
    }),
    frame: new Rectangle(0, 0, trimWidth, trimHeight),
    orig: new Rectangle(0, 0, origWidth, origHeight),
    trim: new Rectangle(trimX, trimY, trimWidth, trimHeight),
  });
}

function compileHeroPrefab(textures: ReadonlyMap<string, number>) {
  const registry = new ComponentRegistry({
    names: { layer: DEFAULT_LAYERS.defs.map((l) => l.name) },
  }).use(transformAuthoring, spriteAuthoring, shapesAuthoring);

  const raw = {
    root: "body",
    entities: {
      body: {
        Transform2D: { x: 100, y: 200 },
        Sprite: { texture: "hero/body.png", anchorX: 0.5, anchorY: 0.5, zIndex: 1 },
      },
      hat: {
        parent: "body",
        Transform2D: { x: 0, y: -24 },
        Sprite: { texture: "hero/hat.png", anchorX: 0.5, anchorY: 1, zIndex: 2 },
      },
      badge: {
        parent: "body",
        Transform2D: { x: 18, y: 6 },
        Primitive2D: { kind: "ellipse", width: 12, height: 12, zIndex: 3 },
      },
    },
  };

  const docs: DocumentSet = new Map([
    ["hero.prefab", parseDocument(JSON.stringify(raw), "hero.prefab", registry)],
  ]);

  return compilePrefab("hero.prefab", {
    documents: docs,
    registry,
    resolveAsset: (kind, path) => {
      if (kind === "texture") return textures.get(path) ?? 0;
      return 0;
    },
  });
}

describe("PrefabPortraitCache & renderPrefabPortrait", () => {
  test("computes combined bounds, centers and fits multi-child layered prefabs for contain and cover", () => {
    withHeadlessDomAdapter(() => {
      const bodyTex = makeTexture(32, 40);
      const hatTex = makeTexture(20, 16);
      const textureMap = new Map<number, Texture>([
        [1, bodyTex],
        [2, hatTex],
      ]);
      const prefab = compileHeroPrefab(
        new Map([
          ["hero/body.png", 1],
          ["hero/hat.png", 2],
        ]),
      );

      // Body at (100, 200) size 32x40 centered -> [84..116, 180..220].
      // Hat at (100, 176) anchor (0.5, 1) size 20x16 -> [90..110, 160..176].
      // Badge ellipse at (118, 206) size 12x12 -> [112..124, 200..212].
      // Combined bounds: [84..124] (width 40), [160..220] (height 60).
      const cache = new PrefabPortraitCache({
        renderer: () => undefined,
        textureOf: (h) => textureMap.get(h),
      });

      const contained = cache.acquire({
        prefab,
        width: 120,
        height: 120,
        padding: 10,
        fit: "contain",
      });

      expect(isPortraitTextureHandle(contained.textureHandle)).toBe(true);
      expect(contained.width).toBe(120);
      expect(contained.height).toBe(120);
      expect(contained.partCount).toBe(3);
      expect(contained.rendered).toBe(false);
      expect(contained.contentBounds.x).toBeCloseTo(84, 5);
      expect(contained.contentBounds.y).toBeCloseTo(160, 5);
      expect(contained.contentBounds.width).toBeCloseTo(40, 5);
      expect(contained.contentBounds.height).toBeCloseTo(60, 5);
      // Inner viewport is 100x100 -> min(100/40, 100/60) = 100/60.
      expect(contained.fitScale).toBeCloseTo(100 / 60, 5);
      // Bounds center is (104, 190); target center is (60, 60).
      expect(contained.offsetX).toBeCloseTo(60 - 104 * (100 / 60), 4);
      expect(contained.offsetY).toBeCloseTo(60 - 190 * (100 / 60), 4);

      const covered = cache.acquire({
        prefab,
        width: 120,
        height: 120,
        padding: 10,
        fit: "cover",
      });
      // max(100/40, 100/60) = 2.5
      expect(covered.fitScale).toBeCloseTo(2.5, 5);
      expect(covered.textureHandle).not.toBe(contained.textureHandle);

      contained.release();
      covered.release();
      cache.dispose();
      expect(bodyTex.destroyed).toBe(false);
      expect(hatTex.destroyed).toBe(false);
    });
  });

  test("uses texture.trim, opaqueBounds, flipX/flipY, rotation, Inherit2D, NineSlice, and partId", () => {
    withHeadlessDomAdapter(() => {
      const trimmed = makeTrimmedTexture(100, 100, 40, 20, 20, 30);
      const untrimmed = makeTexture(64, 64);
      const nineTex = makeTexture(16, 16);
      const textureMap = new Map<number, Texture>([
        [10, trimmed],
        [11, untrimmed],
        [12, nineTex],
      ]);

      const prefab: CompiledPrefab = {
        file: "trimmed.prefab",
        root: 0,
        partIds: ["root", "opaqueChild", "sliceChild"],
        entities: [
          {
            id: "root",
            parent: -1,
            blueprint: defineBlueprint("root", [
              entry(Transform2D, { x: 0, y: 0, scaleX: 2, scaleY: 2 }),
              entry(Sprite, { texture: 10, anchorX: 0.5, anchorY: 0.5, flipX: true }),
            ]),
            references: [],
            relations: [],
          },
          {
            id: "opaqueChild",
            parent: 0,
            blueprint: defineBlueprint("opaqueChild", [
              entry(Transform2D, { x: 10, y: 0 }),
              entry(Inherit2D, { position: true, rotation: false, scale: false }),
              entry(Sprite, { texture: 11, anchorX: 0, anchorY: 0 }),
            ]),
            references: [],
            relations: [],
          },
          {
            id: "sliceChild",
            parent: 0,
            blueprint: defineBlueprint("sliceChild", [
              entry(Transform2D, { x: 0, y: 0 }),
              entry(Sprite, { texture: 12, anchorX: 0, anchorY: 0, visible: false }),
              entry(NineSlice, { width: 48, height: 24, left: 4, top: 4, right: 4, bottom: 4 }),
            ]),
            references: [],
            relations: [],
          },
        ],
      };

      const cache = new PrefabPortraitCache({
        renderer: () => undefined,
        textureOf: (h) => textureMap.get(h),
        opaqueBounds: (h) => (h === 11 ? { x: 10, y: 12, width: 14, height: 18 } : undefined),
      });

      // root trimmed local: [40-50, 20-50]..[60-50, 50-50] = [-10, -30]..[10, 0]
      // flipped X & scaled 2x -> [-20, -60]..[20, 0]
      // opaqueChild pos: (20, 0), scale 1 (Inherit2D scale:false), opaque [10..24, 12..30] -> [30..44, 12..30]
      // Combined: [-20..44] (w 64), [-60..30] (h 90)
      const full = cache.acquire({
        prefab,
        width: 90,
        height: 90,
        flipX: true,
      });
      expect(full.contentBounds).toEqual({ x: -20, y: -60, width: 64, height: 90 });
      expect(full.fitScale).toBeCloseTo(1, 5);
      // FlipX negates sx around center (12, -15) -> offsetX = 45 - 12 * (-1) = 57
      expect(full.offsetX).toBeCloseTo(57, 5);
      expect(full.offsetY).toBeCloseTo(45 - -15 * 1, 5);

      // partId + override revealing sliceChild (48x24)
      const sliceOnly = cache.acquire({
        prefab,
        partId: "sliceChild",
        overrides: { sliceChild: { Sprite: { visible: true } } },
        width: 96,
        height: 48,
      });
      expect(sliceOnly.contentBounds).toEqual({ x: 0, y: 0, width: 48, height: 24 });
      expect(sliceOnly.fitScale).toBeCloseTo(2, 5);

      full.release();
      sliceOnly.release();
      cache.dispose();
    });
  });

  test("renders into RenderTexture via Pixi renderer, draws silhouette outline, and destroys temporary nodes", () => {
    withHeadlessDomAdapter(() => {
      const bodyTex = makeTexture(20, 20);
      const textureMap = new Map<number, Texture>([[1, bodyTex]]);
      const prefab = compileHeroPrefab(new Map([["hero/body.png", 1]]));
      const renderCalls: {
        target: unknown;
        clear: boolean | undefined;
        clearColor: unknown;
        childCount: number;
      }[] = [];
      const mockRenderer = {
        render(opts: {
          container: Container;
          target?: unknown;
          clear?: boolean;
          clearColor?: unknown;
        }) {
          renderCalls.push({
            target: opts.target,
            clear: opts.clear,
            clearColor: opts.clearColor,
            childCount: opts.container.children.length,
          });
        },
      } as unknown as Renderer;

      const handle = renderPrefabPortrait(
        {
          renderer: () => mockRenderer,
          textureOf: (h) => textureMap.get(h),
        },
        {
          prefab,
          width: 64,
          height: 64,
          background: 0x112233,
          backgroundAlpha: 0.5,
          outline: { color: 0xffdd00, width: 2, alpha: 1 },
        },
      );

      expect(handle.rendered).toBe(true);
      expect(handle.partCount).toBe(2); // body Sprite + badge Primitive2D (hat texture 0 skipped)
      // Two passes for combined silhouette outline: tempRt content + final outline+center pass
      expect(renderCalls.length).toBe(2);
      expect(renderCalls[0]!.childCount).toBe(2);
      expect(renderCalls[1]!.target).toBe(handle.texture);
      expect(renderCalls[1]!.childCount).toBe(9); // 8 outline offsets + 1 center
      expect(renderCalls[1]!.clear).toBe(true);

      const rt = handle.texture;
      handle.release();
      expect(rt.destroyed).toBe(true);
      expect(bodyTex.destroyed).toBe(false);
    });
  });

  test("deduplicates identical requests via deterministic cache key, ref-counts, invalidates, and disposes cleanly", () => {
    withHeadlessDomAdapter(() => {
      const tex1 = makeTexture(32, 32);
      const tex2 = makeTexture(32, 32);
      const textureMap = new Map<number, Texture>([
        [1, tex1],
        [2, tex2],
      ]);
      const prefab = compileHeroPrefab(
        new Map([
          ["hero/body.png", 1],
          ["hero/hat.png", 2],
        ]),
      );

      const cache = new PrefabPortraitCache({
        renderer: () => undefined,
        textureOf: (h) => textureMap.get(h),
      });

      const a = cache.acquire({
        prefab,
        width: 64,
        height: 64,
        overrides: { body: { Sprite: { tint: 0xff0000, alpha: 0.9 } } },
      });
      // Different object reference, different key order, structurally equal override -> cache hit!
      const b = cache.acquire({
        prefab,
        width: 64,
        height: 64,
        overrides: { body: { Sprite: { alpha: 0.9, tint: 0xff0000 } } },
      });

      expect(b.textureHandle).toBe(a.textureHandle);
      expect(b.texture).toBe(a.texture);
      expect(b.key).toBe(a.key);
      expect(a.refCount).toBe(2);
      expect(cache.stats()).toEqual({ activeCount: 1, unusedCount: 0, totalRefs: 2 });

      // Release one ref -> texture stays alive
      a.release();
      a.release(); // idempotent
      expect(b.refCount).toBe(1);
      expect(b.texture.destroyed).toBe(false);
      expect(cache.textureOf(b.textureHandle)).toBe(b.texture);

      // Release last ref -> immediately disposed when maxUnusedEntries === 0
      const rt = b.texture;
      b.release();
      expect(rt.destroyed).toBe(true);
      expect(cache.textureOf(b.textureHandle)).toBeUndefined();
      expect(cache.stats()).toEqual({ activeCount: 0, unusedCount: 0, totalRefs: 0 });

      // Invalidation by prefab and handle
      const c = cache.acquire({ prefab, width: 48, height: 48 });
      expect(cache.invalidateHandle(c.textureHandle)).toBe(true);
      expect(c.texture.destroyed).toBe(true);
      c.release(); // safe no-op after invalidation

      const d = cache.acquire({ prefab, width: 80, height: 80 });
      expect(cache.invalidateByPrefab(prefab)).toBe(1);
      expect(d.texture.destroyed).toBe(true);

      // LRU retention when maxUnusedEntries > 0
      const lruCache = new PrefabPortraitCache({
        renderer: () => undefined,
        textureOf: (h) => textureMap.get(h),
        maxUnusedEntries: 1,
      });
      const p1 = lruCache.acquire({ prefab, width: 32, height: 32 });
      const p2 = lruCache.acquire({ prefab, width: 40, height: 40 });
      const rt1 = p1.texture;
      const rt2 = p2.texture;
      p1.release();
      expect(rt1.destroyed).toBe(false);
      expect(lruCache.stats().unusedCount).toBe(1);
      p2.release(); // evicts p1 because maxUnusedEntries = 1
      expect(rt1.destroyed).toBe(true);
      expect(rt2.destroyed).toBe(false);
      expect(lruCache.evictUnused()).toBe(1);
      expect(rt2.destroyed).toBe(true);
      lruCache.dispose();
      cache.dispose();
    });
  });

  test("fails explicitly on invalid prefab, bad overrides, unloaded textures, empty bounds, and disposed renderer", () => {
    withHeadlessDomAdapter(() => {
      const tex1 = makeTexture(16, 16);
      const textureMap = new Map<number, Texture>([[1, tex1]]);
      const prefab = compileHeroPrefab(
        new Map([
          ["hero/body.png", 1],
          ["hero/hat.png", 99], // 99 not loaded!
        ]),
      );

      const cache = new PrefabPortraitCache({
        renderer: () => undefined,
        textureOf: (h) => textureMap.get(h),
      });

      expect(() =>
        cache.acquire({ prefab: null as unknown as CompiledPrefab, width: 64, height: 64 }),
      ).toThrow(/invalid CompiledPrefab/);

      expect(() => cache.acquire({ prefab, width: 0, height: 64 })).toThrow(/width and height/);

      expect(() => cache.acquire({ prefab, width: 64, height: 64, padding: 32 })).toThrow(
        /padding leaves non-positive/,
      );

      expect(() =>
        cache.acquire({
          prefab,
          width: 64,
          height: 64,
          overrides: { missing: { Sprite: { alpha: 0.5 } } } as never,
        }),
      ).toThrow(/no entity "missing"/);

      // Unloaded texture 99 throws PrefabPortraitNotReadyError and caches nothing
      expect(() => cache.acquire({ prefab, width: 64, height: 64 })).toThrow(
        PrefabPortraitNotReadyError,
      );
      expect(cache.stats().activeCount).toBe(0);

      // Hiding all visible renderables produces empty bounds error unless allowEmpty: true
      expect(() =>
        cache.acquire({
          prefab,
          width: 64,
          height: 64,
          overrides: {
            body: { Sprite: { visible: false } },
            hat: { Sprite: { visible: false } },
            badge: { Primitive2D: { visible: false } },
          },
        }),
      ).toThrow(/no visible renderable bounds/);

      const emptyAllowed = cache.acquire({
        prefab,
        width: 64,
        height: 64,
        allowEmpty: true,
        overrides: {
          body: { Sprite: { visible: false } },
          hat: { Sprite: { visible: false } },
          badge: { Primitive2D: { visible: false } },
        },
      });
      expect(emptyAllowed.partCount).toBe(0);
      emptyAllowed.release();

      // Disposed cache throws explicitly
      cache.dispose();
      expect(() => cache.acquire({ prefab, width: 64, height: 64 })).toThrow(/disposed/);
    });
  });

  test("integrates with PixiRender lifecycle, textureOf/textureSize, createPrefabPortraitSource, and dispose", async () => {
    await withHeadlessDomAdapter(async () => {
      const gate = Promise.withResolvers<void>();
      const { platform } = createMockWebGPUPlatform({
        loadImage: (url) =>
          Effect.promise(async () => {
            await gate.promise;
            return {
              source: { width: 32, height: 32, url } as unknown as HTMLImageElement,
              width: 32,
              height: 32,
            };
          }),
      });
      let renders = 0;
      const mock = createMockOpenWebGPU({
        render: () => {
          renders++;
        },
      });

      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const app = yield* buildApp(
              createApp()
                .use(transformPlugin)
                .use(renderComponentsPlugin)
                .use(assetsPlugin)
                .use(spritePlugin)
                .use(shapesPlugin()),
            );
            const assets = app.get(Assets);
            const renderScope = yield* Scope.make();
            const pixiRender = yield* PixiRender.make(
              app,
              assets,
              platform,
              DEFAULT_LAYERS,
              { backend: "webgpu", fallback: "webgl2" },
              async () => mock.opened,
            ).pipe(Scope.provide(renderScope));

            const bodyHandle = assets.texture("hero/body.png");
            const hatHandle = assets.texture("hero/hat.png");
            const prefab = compileHeroPrefab(
              new Map([
                ["hero/body.png", bodyHandle],
                ["hero/hat.png", hatHandle],
              ]),
            );

            const source = createPrefabPortraitSource(pixiRender);
            expect(source.resolve({ prefab, width: 96, height: 96 }).status).toBe("loading");

            gate.resolve();
            yield* assets.whenLoaded([bodyHandle, hatHandle]);

            const resolved = source.resolve({ prefab, width: 96, height: 96 });
            expect(resolved.status).toBe("ready");
            if (resolved.status !== "ready") throw new Error("expected ready");

            const handle = resolved.portrait.textureHandle;
            expect(isPortraitTextureHandle(handle)).toBe(true);
            expect(pixiRender.textureSize(handle)).toEqual({ width: 96, height: 96 });
            expect(renders).toBe(1);

            // Context loss invalidates render targets and bumps version, then re-renders lazily
            const prevVersion = pixiRender.prefabPortraitCache.versionOf(handle);
            (
              mock.renderer.runners as unknown as {
                contextChange: { emit(): void };
              }
            ).contextChange.emit();
            expect(pixiRender.prefabPortraitCache.versionOf(handle)).toBeGreaterThan(prevVersion);
            expect(pixiRender.prefabPortraitCache.textureOf(handle)).toBeDefined();
            expect(renders).toBe(2);

            const rt = pixiRender.prefabPortraitCache.textureOf(handle)!;
            yield* Scope.close(renderScope, Exit.void);
            expect(rt.destroyed).toBe(true);
            expect(() =>
              pixiRender.acquirePrefabPortrait({ prefab, width: 64, height: 64 }),
            ).toThrow(/disposed/);
          }),
        ),
      );
    });
  });

  test("UI Image node consumes PixiRender portrait handle directly via Render.textureSize and UiSync", async () => {
    await withHeadlessDomAdapter(async () => {
      const { basePlatform, platform } = createMockWebGPUPlatform({
        createCanvas: createMockCanvas,
        loadImage: (url) =>
          Effect.succeed({
            source: { width: 32, height: 32, url } as unknown as HTMLImageElement,
            width: 32,
            height: 32,
          }),
      });
      const mock = createMockOpenWebGPU({ render: () => {} });
      let pixiRender!: PixiRender;

      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const app = yield* buildApp(
              createApp()
                .use(transformPlugin)
                .use(assetsPlugin)
                .use(spritePlugin)
                .use(shapesPlugin())
                .use(
                  makePixiRenderPlugin({
                    platform,
                    open: async () => mock.opened,
                    providePlatform: true,
                    withFrame: true,
                    onCreated: (r) => {
                      pixiRender = r;
                    },
                  }),
                )
                .use(textPlugin())
                .use(pixiText())
                .use(uiPlugin({ platform: basePlatform }))
                .use(pixiUi()),
            );

            const assets = app.get(Assets);
            const bodyHandle = assets.texture("hero/body.png");
            const hatHandle = assets.texture("hero/hat.png");
            const prefab = compileHeroPrefab(
              new Map([
                ["hero/body.png", bodyHandle],
                ["hero/hat.png", hatHandle],
              ]),
            );
            yield* assets.whenLoaded([bodyHandle, hatHandle]);

            const portrait = pixiRender.acquirePrefabPortrait({
              prefab,
              width: 96,
              height: 96,
            });
            let imgNode!: UiNode;
            const ui = app.get(UiApi);
            const unmount = ui.mount(() =>
              Image({
                src: portrait.textureHandle,
                ref: (n) => {
                  imgNode = n;
                },
              }),
            );
            app.frame(1 / 60);

            expect(imgNode.image?.texture).toBe(portrait.textureHandle);
            expect(imgNode.image?.width).toBe(96);
            expect(imgNode.image?.height).toBe(96);
            expect(ui.pendingImages.size).toBe(0);

            unmount();
            portrait.release();
          }),
        ),
      );
    });
  });

  test("regression: get() lifecycle, deferred renderer attachment, CanvasTexture source error safety, and destroyEntry refCount", () => {
    withHeadlessDomAdapter(() => {
      const tex1 = makeTexture(20, 20);
      const textureMap = new Map<number, Texture>([[1, tex1]]);
      const prefab: CompiledPrefab = {
        file: "reg#1.prefab",
        root: 0,
        partIds: ["body"],
        entities: [
          {
            id: "body",
            parent: -1,
            blueprint: defineBlueprint("body", [
              entry(Transform2D), // init === undefined (must resolve schema defaults!)
              entry(Sprite, { texture: 1, tint: 0xabcdef }),
              entry(Material, { shader: 55, map: 56 }),
            ]),
            references: [],
            relations: [],
          },
        ],
      };

      let activeRenderer: Renderer | undefined;
      let renderCount = 0;
      const mockRenderer = {
        render() {
          renderCount++;
        },
      } as unknown as Renderer;

      // 1. Acquire while renderer is undefined -> marks needsRerender, renders once renderer attaches
      const cache = new PrefabPortraitCache({
        renderer: () => activeRenderer,
        textureOf: (h) => textureMap.get(h),
        shaderOf: () => undefined,
        maxUnusedEntries: 1,
      });

      // With Sprite.texture !== 0, missing Material.shader throws NotReadyError;
      // with Sprite.texture === 0 + allowEmpty, unused Material must NOT be checked.
      const emptyMat = cache.acquire({
        prefab,
        width: 32,
        height: 32,
        allowEmpty: true,
        overrides: { body: { Sprite: { texture: 0 } } },
      });
      expect(emptyMat.rendered).toBe(false);
      emptyMat.release();

      // Re-create prefab without missing Material shader for normal acquire while headless
      const plainPrefab: CompiledPrefab = {
        ...prefab,
        entities: [
          {
            id: "body",
            parent: -1,
            blueprint: defineBlueprint("body", [
              entry(Transform2D),
              entry(Sprite, { texture: 1, tint: 0xabcdef }),
            ]),
            references: [],
            relations: [],
          },
        ],
      };

      const deferred = cache.acquire({ prefab: plainPrefab, width: 40, height: 40 });
      expect(deferred.rendered).toBe(false);
      expect(deferred.contentBounds).toEqual({ x: -10, y: -10, width: 20, height: 20 });

      // Release to LRU unused list, attach renderer, re-acquire via get() -> deduplicates unusedOrder & renders
      deferred.release();
      activeRenderer = mockRenderer;
      const reacquired = cache.get(deferred.key);
      expect(reacquired).toBeDefined();
      expect(renderCount).toBe(1);
      expect(reacquired!.refCount).toBe(1);

      // Releasing again keeps entry in LRU (1 slot) without double-entry bugs
      reacquired!.release();
      expect(cache.stats()).toEqual({ activeCount: 0, unusedCount: 1, totalRefs: 0 });
      const secondGet = cache.get(deferred.key)!;
      expect(secondGet.refCount).toBe(1);

      // Explicit invalidation resets refCount on invalidated handle to 0
      expect(cache.invalidate(secondGet.key)).toBe(true);
      expect(secondGet.refCount).toBe(0);
      secondGet.release();

      // After context loss while texture is temporarily unloaded, textureOf() must not throw
      const live = cache.acquire({ prefab: plainPrefab, width: 48, height: 48 });
      expect(renderCount).toBe(2);
      cache.invalidateRenderTargets();
      textureMap.delete(1);
      expect(cache.textureOf(live.textureHandle)).toBe(live.texture); // no throw
      textureMap.set(1, tex1);
      expect(cache.textureOf(live.textureHandle)).toBe(live.texture); // re-renders once reloaded
      expect(renderCount).toBe(3);

      // allowEmpty rerender renders clear pass when renderer attaches
      const emptyOnly = cache.acquire({
        prefab: plainPrefab,
        width: 24,
        height: 24,
        allowEmpty: true,
        overrides: { body: { Sprite: { visible: false } } },
      });
      expect(emptyOnly.rendered).toBe(true);
      cache.invalidateRenderTargets();
      expect(cache.textureOf(emptyOnly.textureHandle)).toBe(emptyOnly.texture);
      expect(renderCount).toBe(5);
      emptyOnly.release();
      live.release();

      // get() throws on disposed cache
      cache.dispose();
      expect(() => cache.get(deferred.key)).toThrow(/disposed/);

      // createPrefabPortraitSource catches errors thrown by assets.status() (e.g. CanvasTexture handle)
      const canvasHandle = 0x8000_0001;
      const canvasPrefab: CompiledPrefab = {
        file: "canvas.prefab",
        root: 0,
        partIds: ["body"],
        entities: [
          {
            id: "body",
            parent: -1,
            blueprint: defineBlueprint("body", [
              entry(Transform2D),
              entry(Sprite, { texture: canvasHandle }),
            ]),
            references: [],
            relations: [],
          },
        ],
      };
      const sourceCache = new PrefabPortraitCache({
        renderer: () => undefined,
        textureOf: () => undefined,
      });
      const source = createPrefabPortraitSource(sourceCache, {
        status(h) {
          throw new Error(`unknown asset handle ${h}`);
        },
      });
      const errSnap = source.resolve({ prefab: canvasPrefab, width: 32, height: 32 });
      expect(errSnap.status).toBe("error");
      sourceCache.dispose();
    });
  });

  test("regression: world-space SpriteOutline bounds, det===0 guard, opaqueBounds/references/undefined-override cache keys", () => {
    withHeadlessDomAdapter(() => {
      const tex1 = makeTexture(20, 20);
      const textureMap = new Map<number, Texture>([[1, tex1]]);
      const cache = new PrefabPortraitCache({
        renderer: () => undefined,
        textureOf: (h) => textureMap.get(h),
      });

      // Scaled 2x sprite with world-space SpriteOutline width 3 -> world bounds [-23..23, -23..23]
      const outlinePrefab: CompiledPrefab = {
        file: "outline.prefab",
        root: 0,
        partIds: ["body"],
        entities: [
          {
            id: "body",
            parent: -1,
            blueprint: defineBlueprint("body", [
              entry(Transform2D, { scaleX: 2, scaleY: 2 }),
              entry(Sprite, { texture: 1, anchorX: 0.5, anchorY: 0.5, tint: 0x123456 }),
              entry(SpriteOutline, { color: 0xff0000, width: 3, alpha: 1 }),
            ]),
            references: [],
            relations: [],
          },
        ],
      };

      const outlined = cache.acquire({ prefab: outlinePrefab, width: 64, height: 64 });
      expect(outlined.contentBounds).toEqual({ x: -23, y: -23, width: 46, height: 46 });

      // Zero-scale (det === 0) SpriteOutline must not produce NaN bounds or crash OutlineNode
      const mixedZeroScale: CompiledPrefab = {
        file: "mixed-outline.prefab",
        root: 0,
        partIds: ["base", "zero"],
        entities: [
          {
            id: "base",
            parent: -1,
            blueprint: defineBlueprint("base", [
              entry(Transform2D),
              entry(Sprite, { texture: 1, anchorX: 0.5, anchorY: 0.5 }),
            ]),
            references: [],
            relations: [],
          },
          {
            id: "zero",
            parent: -1,
            blueprint: defineBlueprint("zero", [
              entry(Transform2D, { scaleX: 0, scaleY: 1 }),
              entry(Sprite, { texture: 1, anchorX: 0.5, anchorY: 0.5 }),
              entry(SpriteOutline, { color: 0xff0000, width: 3, alpha: 1 }),
            ]),
            references: [],
            relations: [],
          },
        ],
      };
      const zeroGuarded = cache.acquire({ prefab: mixedZeroScale, width: 64, height: 64 });
      expect(Number.isFinite(zeroGuarded.contentBounds.width)).toBe(true);
      expect(zeroGuarded.contentBounds).toEqual({ x: -10, y: -10, width: 20, height: 20 });
      zeroGuarded.release();

      // undefined override field does not poison cache key or reset base values
      const withUndefinedTint = cache.acquire({
        prefab: outlinePrefab,
        width: 64,
        height: 64,
        overrides: { body: { Sprite: { tint: undefined } } },
      });
      expect(withUndefinedTint.key).toBe(outlined.key);
      expect(withUndefinedTint.textureHandle).toBe(outlined.textureHandle);

      // Different options.opaqueBounds produce distinct cache entries
      const withOpaque = cache.acquire({
        prefab: outlinePrefab,
        width: 64,
        height: 64,
        opaqueBounds: () => ({ x: 2, y: 2, width: 10, height: 10 }),
      });
      expect(withOpaque.key).not.toBe(outlined.key);
      expect(withOpaque.textureHandle).not.toBe(outlined.textureHandle);

      // entity.references (Inherit2D.within) affects cache key
      const refA: CompiledPrefab = {
        file: "ref.prefab",
        root: 0,
        partIds: ["root", "mid", "leaf"],
        entities: [
          {
            id: "root",
            parent: -1,
            blueprint: defineBlueprint("root", [entry(Transform2D, { x: 10 })]),
            references: [],
            relations: [],
          },
          {
            id: "mid",
            parent: 0,
            blueprint: defineBlueprint("mid", [entry(Transform2D, { x: 20 })]),
            references: [],
            relations: [],
          },
          {
            id: "leaf",
            parent: 1,
            blueprint: defineBlueprint("leaf", [
              entry(Transform2D, { x: 1 }),
              entry(Inherit2D, { position: false }),
              entry(Sprite, { texture: 1, anchorX: 0, anchorY: 0 }),
            ]),
            references: [{ def: Inherit2D, fields: { within: 0 } }],
            relations: [],
          },
        ],
      };
      const refB: CompiledPrefab = {
        ...refA,
        entities: [
          refA.entities[0]!,
          refA.entities[1]!,
          {
            ...refA.entities[2]!,
            references: [{ def: Inherit2D, fields: { within: 1 } }],
          },
        ],
      };
      const handleA = cache.acquire({ prefab: refA, width: 64, height: 64 });
      const handleB = cache.acquire({ prefab: refB, width: 64, height: 64 });
      expect(handleA.key).not.toBe(handleB.key);
      expect(handleA.contentBounds.x).toBeCloseTo(11, 5);
      expect(handleB.contentBounds.x).toBeCloseTo(31, 5);

      outlined.release();
      withUndefinedTint.release();
      withOpaque.release();
      handleA.release();
      handleB.release();
      cache.dispose();
    });
  });
});
