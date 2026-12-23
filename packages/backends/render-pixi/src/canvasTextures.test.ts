import { expect, test } from "bun:test";
import { Assets, assetsPlugin } from "@takten/assets";
import { buildApp, createApp } from "@takten/core";
import { runTest } from "@takten/core/testing";
import {
  createCanvasTexture,
  defineShader,
  isCanvasTextureHandle,
  markCanvasTextureDirty,
  PostShader,
  shaderHandle,
  view2D,
} from "@takten/render";
import { Sprite, spritePlugin } from "@takten/sprite";
import { textPlugin } from "@takten/text";
import { addTransform, Transform2D, transformPlugin } from "@takten/transform";
import { Box as UiBox, Image as UiImage, UiApi, uiPlugin, type UiNode } from "@takten/ui";
import { Effect } from "effect";
import {
  Container,
  GlTextureSystem,
  GpuTextureSystem,
  Mesh,
  Texture,
  TextureSource,
  type GlTexture,
  type Renderer,
  type WebGLRenderer,
  type WebGPURenderer,
} from "pixi.js";

import { PixiRender, type PixiPlatform } from "./backend";
import {
  PixiCanvasTextureStore,
  SHARED_CANVAS_UPLOAD,
  UNUPLOADED_CANVAS_UPLOAD,
  sharedCanvasUploader,
} from "./canvasTextures";
import type { OpenRenderer } from "./device";
import {
  createMockRunners,
  createMockWebGPUDevice,
  createMockWebGPUPlatform,
  makePixiRenderPlugin,
  withHeadlessDomAdapter,
} from "./renderTestHarness";
import { pixiText } from "./text";
import { pixiUi } from "./ui";

test("PixiCanvasTextureStore reuses a single CanvasSource, configures mini-game sharedCanvas flags, and frees GPU resources on dispose", () => {
  const store = new PixiCanvasTextureStore();
  const canvas = { width: 1432, height: 476 };
  const tex = store.create(42, canvas, 716, 238, 2, "linear", true);
  const source = store.sourceOf(42)!;

  expect(store.get(42)).toBe(tex);
  // At rest before any gated upload, source stays disarmed so Pixi cannot upload behind hidden gates.
  expect(source.uploadMethodId).toBe(UNUPLOADED_CANVAS_UPLOAD);
  expect(source.resource).toBeUndefined();
  expect(source.addressMode).toBe("clamp-to-edge");
  expect(source.autoGenerateMipmaps).toBe(false);
  expect(source.resolution).toBe(2);
  expect(source.width).toBe(716);
  expect(source.height).toBe(238);

  let updates = 0;
  let methodDuringUpload = "";
  const onGpuUpload = () => {
    updates++;
    methodDuringUpload = source.uploadMethodId;
  };
  source.on("update", onGpuUpload);
  source.on("resize", onGpuUpload);
  expect(store.upload(42, { canvas, width: 716, height: 238, pixelRatio: 2 })).toBe(true);
  expect(updates).toBe(1);
  expect(methodDuringUpload).toBe(SHARED_CANVAS_UPLOAD);
  expect(source.uploadMethodId).toBe(UNUPLOADED_CANVAS_UPLOAD);

  // Resizing the external canvas updates the single reused source in place with a SINGLE GPU upload (not double).
  canvas.width = 716;
  canvas.height = 238;
  store.upload(42, { canvas, width: 358, height: 119, pixelRatio: 2 });
  expect(store.sourceOf(42)).toBe(source);
  expect(source.pixelWidth).toBe(716);
  expect(source.pixelHeight).toBe(238);
  expect(tex.width).toBe(358);
  expect(tex.height).toBe(119);
  expect(updates).toBe(2);

  // Dispose destroys both Texture and CanvasSource and prevents further uploads.
  store.dispose(42);
  expect(store.get(42)).toBeUndefined();
  expect(tex.destroyed).toBe(true);
  expect(source.destroyed).toBe(true);
  expect(store.upload(42, { canvas, width: 358, height: 119, pixelRatio: 2 })).toBe(false);
});

test("sharedCanvasUploader uses the 6-argument WebGL texImage2D path for cross-context mini-game canvases", () => {
  const store = new PixiCanvasTextureStore();
  const canvas = { width: 512, height: 256 };
  store.create(7, canvas, 256, 128, 2, "linear", true);
  store.upload(7, { canvas, width: 256, height: 128, pixelRatio: 2 });
  const source = store.sourceOf(7)!;

  const calls: unknown[][] = [];
  const gl = {
    RGBA: 0x1908,
    UNSIGNED_BYTE: 0x1401,
    texImage2D(...args: unknown[]) {
      calls.push(args);
    },
  } as unknown as WebGL2RenderingContext;
  const glTexture = { target: 0x0de1, width: 0, height: 0 } as unknown as GlTexture;

  sharedCanvasUploader.upload(source, glTexture, gl, 2);

  expect(calls).toHaveLength(1);
  expect(calls[0]).toEqual([0x0de1, 0, 0x1908, 0x1908, 0x1401, canvas]);
  expect(glTexture.width).toBe(512);
  expect(glTexture.height).toBe(256);

  store.disposeAll();
});

function createFakeExternalCanvas(initialW: number, initialH: number, fillByte: number) {
  let w = initialW;
  let h = initialH;
  let widthWrites = 0;
  let heightWrites = 0;
  let pixels = new Uint8Array(w * h * 4).fill(fillByte);
  return {
    get width() {
      return w;
    },
    set width(next: number) {
      widthWrites++;
      w = next;
      // HTMLCanvasElement spec: assigning width/height clears the backing bitmap to transparent black!
      pixels = new Uint8Array(Math.max(1, w * h * 4));
    },
    get height() {
      return h;
    },
    set height(next: number) {
      heightWrites++;
      h = next;
      pixels = new Uint8Array(Math.max(1, w * h * 4));
    },
    resizeByCaller(nextW: number, nextH: number, byteValue: number) {
      w = nextW;
      h = nextH;
      pixels = new Uint8Array(w * h * 4).fill(byteValue);
    },
    get pixels() {
      return pixels;
    },
    get externalMutations() {
      return widthWrites + heightWrites;
    },
  };
}

function makeFakeRendererOpen(): {
  opened: OpenRenderer;
  glUploads: number[];
} {
  const glUploads: number[] = [];
  const gl = {
    TEXTURE_2D: 0x0de1,
    RGBA: 0x1908,
    RGBA8: 0x8058,
    UNSIGNED_BYTE: 0x1401,
    TEXTURE0: 0x84c0,
    UNPACK_PREMULTIPLY_ALPHA_WEBGL: 0x9241,
    CLAMP_TO_EDGE: 0x812f,
    LINEAR: 0x2601,
    NEAREST: 0x2600,
    TEXTURE_WRAP_S: 0x2802,
    TEXTURE_WRAP_T: 0x2803,
    TEXTURE_MIN_FILTER: 0x2801,
    TEXTURE_MAG_FILTER: 0x2800,
    createTexture: () => ({}),
    getExtension: () => null,
    deleteTexture() {},
    bindTexture() {},
    activeTexture() {},
    pixelStorei() {},
    texParameteri() {},
    texImage2D(...args: unknown[]) {
      glUploads.push(args.length);
    },
    texSubImage2D(...args: unknown[]) {
      glUploads.push(args.length);
    },
  } as unknown as WebGL2RenderingContext;

  const rendererStub = {
    uid: 99,
    name: "webgl",
    gl,
    gc: { now: 1, addResource() {}, addResourceHash() {} },
    limits: { maxTextures: 16 },
    context: {
      webGLVersion: 2,
      extensions: {},
      supports: { nonPowOf2wrapping: true, nonPowOf2mipmaps: true },
    },
    runners: createMockRunners(),
    background: { color: 0, colorRgba: [0, 0, 0, 1] },
    view: { texture: { source: PixiCanvasTextureStore } },
    resize() {},
    render() {},
    destroy() {},
  } as unknown as Renderer;

  let texSystem!: GlTextureSystem;
  withHeadlessDomAdapter(
    () => {
      texSystem = new GlTextureSystem(rendererStub as unknown as WebGLRenderer);
      (texSystem as unknown as { contextChange(c: WebGL2RenderingContext): void }).contextChange(
        gl,
      );
      glUploads.length = 0;
    },
    { getWebGLRenderingContext: () => class {} as unknown as typeof WebGLRenderingContext },
  );
  (rendererStub as unknown as { texture: GlTextureSystem }).texture = texSystem;
  (rendererStub.view as unknown as { texture: { source: unknown } }).texture = {
    source: new PixiCanvasTextureStore().create(
      1,
      { width: 1, height: 1 },
      1,
      1,
      1,
      "linear",
      false,
    ).source,
  };
  (
    rendererStub as unknown as { render: (opts: { container?: { visible?: boolean } }) => void }
  ).render = () => {};

  return {
    opened: {
      renderer: rendererStub,
      backend: "webgl2",
      readsAstc: false,
      compile: async () => {},
    },
    glUploads,
  };
}

function makeWebGPUOpen(uid: number) {
  let copies = 0;
  const uploadedBytes: number[] = [];
  const { device, lost } = createMockWebGPUDevice({
    onCopyExternalImage: (src) => {
      copies++;
      uploadedBytes.push(src.source?.pixels?.[0] ?? -1);
    },
    onDestroy: () => {
      lost.resolve({ reason: "unknown", message: "lost" } as GPUDeviceLostInfo);
    },
  });

  let gpuTexSys!: GpuTextureSystem;
  const rendererStub = {
    uid,
    name: "webgpu",
    device,
    gc: { now: 1, addResource() {}, addResourceHash() {}, addCollection() {} },
    runners: createMockRunners(),
    background: { color: 0, colorRgba: [0, 0, 0, 1] },
    view: { texture: { source: new TextureSource({ width: 320, height: 180 }) } },
    filter: {},
    resize() {},
    render() {},
    destroy() {
      // Real Pixi WebGPURenderer.destroy() destroys GpuTextureSystem, nulling `gpuTexSys._renderer = null`.
      gpuTexSys.destroy();
    },
  } as unknown as Renderer;

  gpuTexSys = new GpuTextureSystem(rendererStub as unknown as WebGPURenderer);
  (gpuTexSys as unknown as { contextChange(gpu: { device: GPUDevice }): void }).contextChange({
    device,
  });
  (rendererStub as unknown as { texture: GpuTextureSystem }).texture = gpuTexSys;

  return {
    opened: {
      renderer: rendererStub,
      backend: "webgpu" as const,
      readsAstc: false,
      device,
      compile: async () => {},
    },
    getCopies: () => copies,
    uploadedBytes,
    triggerDeviceLost: () =>
      lost.resolve({ reason: "unknown", message: "lost" } as GPUDeviceLostInfo),
  };
}

function buildCanvasRenderApp(options: {
  readonly platform: PixiPlatform;
  readonly basePlatform?: ReturnType<typeof createMockWebGPUPlatform>["basePlatform"];
  readonly open: () => Promise<OpenRenderer>;
  readonly backend?: "webgpu" | "webgl2";
  readonly withUi?: boolean;
}) {
  return Effect.gen(function* () {
    let pixiRender!: PixiRender;
    const renderPlugin = makePixiRenderPlugin({
      platform: options.platform,
      open: options.open,
      backend: options.backend,
      providePlatform: options.withUi,
      withFrame: options.withUi,
      onCreated: (built) => {
        pixiRender = built;
      },
    });
    const base = createApp().use(transformPlugin).use(assetsPlugin).use(spritePlugin);
    const app =
      options.withUi && options.basePlatform
        ? yield* buildApp(
            base
              .use(textPlugin({ platform: options.basePlatform }))
              .use(renderPlugin)
              .use(pixiText())
              .use(uiPlugin({ platform: options.basePlatform }))
              .use(pixiUi()),
          )
        : yield* buildApp(base.use(renderPlugin));
    return { app, pixiRender };
  });
}

function makeStagingCanvasFactory(onDrawImage?: () => void) {
  return (w: number, h: number) => {
    let cw = w;
    let ch = h;
    return {
      get width() {
        return cw;
      },
      set width(v: number) {
        cw = v;
      },
      get height() {
        return ch;
      },
      set height(v: number) {
        ch = v;
      },
      getContext(kind: string) {
        if (kind !== "2d") return null;
        return {
          save() {},
          restore() {},
          scale() {},
          clearRect() {},
          fillRect() {},
          fillText() {},
          strokeText() {},
          resetTransform() {},
          measureText: (t: string) => ({
            width: t.length * 8,
            actualBoundingBoxAscent: 8,
            actualBoundingBoxDescent: 2,
            actualBoundingBoxLeft: 0,
            actualBoundingBoxRight: t.length * 8,
          }),
          getImageData: (_x: number, _y: number, iw: number, ih: number) => ({
            data: new Uint8ClampedArray(iw * ih * 4),
            width: iw,
            height: ih,
          }),
          drawImage() {
            onDrawImage?.();
          },
        };
      },
    } as unknown as HTMLCanvasElement;
  };
}

function makeStagingDomOverrides() {
  return {
    createCanvas: (w = 1, h = 1) =>
      ({
        width: w,
        height: h,
        getContext: (kind: string) => (kind === "2d" ? { clearRect() {}, drawImage() {} } : null),
      }) as unknown as HTMLCanvasElement,
    getWebGLRenderingContext: () => class {} as unknown as typeof WebGLRenderingContext,
  };
}

test("external canvas pixels and dimensions are never mutated by backend, and resize uploads once with immediate new size", () => {
  const external = createFakeExternalCanvas(2148, 714, 0xab);
  let stagingCreated = 0;
  let stagingDraws = 0;

  const store = new PixiCanvasTextureStore((w, h) => {
    stagingCreated++;
    let sw = w;
    let sh = h;
    return {
      get width() {
        return sw;
      },
      set width(v: number) {
        sw = v;
      },
      get height() {
        return sh;
      },
      set height(v: number) {
        sh = v;
      },
      getContext(kind: string) {
        if (kind !== "2d") return null;
        return {
          clearRect() {},
          drawImage() {
            stagingDraws++;
          },
        };
      },
    } as unknown as HTMLCanvasElement;
  });

  // 3x DPR external canvas capped to pixelRatio = 2 -> internal staging 1432x476, external stays 2148x714 untouched!
  const tex = store.create(10, external, 716, 238, 2, "linear", false);
  const source = store.sourceOf(10)!;
  const { opened, glUploads } = makeFakeRendererOpen();
  const glTexSys = (opened.renderer as unknown as { texture: GlTextureSystem }).texture;

  expect(external.width).toBe(2148);
  expect(external.height).toBe(714);
  expect(external.externalMutations).toBe(0);
  expect(external.pixels[0]).toBe(0xab);
  expect(external.pixels[external.pixels.length - 1]).toBe(0xab);
  // Before any gated upload, initializing the GL source must NOT upload external pixels!
  glTexSys.initSource(source);
  expect(glUploads).toHaveLength(0);
  expect(stagingDraws).toBe(0);

  // First gated upload performs a single GL upload via internal staging.
  store.upload(10, { canvas: external, width: 716, height: 238, pixelRatio: 2 }, opened.renderer);
  expect(stagingCreated).toBe(1);
  expect(glUploads).toHaveLength(1);

  // Resize external canvas from 2148x714 (716x238 @ 3x) to 1500x600 (500x200 @ 3x -> 1000x400 @ 2x).
  external.resizeByCaller(1500, 600, 0xcd);
  store.upload(10, {
    canvas: external,
    width: 500,
    height: 200,
    pixelRatio: 2,
  });

  // External canvas was NEVER mutated or cleared by backend!
  expect(external.width).toBe(1500);
  expect(external.height).toBe(600);
  expect(external.externalMutations).toBe(0);
  expect(external.pixels[0]).toBe(0xcd);
  // Single clean upload on resize (total 2 uploads, NOT 3!).
  expect(glUploads).toHaveLength(2);
  expect(stagingDraws).toBeGreaterThanOrEqual(1);
  expect(tex.width).toBe(500);
  expect(tex.height).toBe(200);
  expect(source.pixelWidth).toBe(1000);
  expect(source.pixelHeight).toBe(400);

  store.dispose(10);
});

test("PixiRender uploads live canvas bound only to PostShader.map, skips culled offscreen Sprite, and cleans up on dispose", async () => {
  await withHeadlessDomAdapter(() =>
    runTest(
      Effect.gen(function* () {
        const { platform } = createMockWebGPUPlatform();
        const { opened } = makeFakeRendererOpen();
        const { app, pixiRender } = yield* buildCanvasRenderApp({
          platform,
          open: async () => opened,
        });
        const assets = app.get(Assets);

        // 1. Live canvas bound ONLY to active PostShader.map MUST upload on frame().
        const postCanvas = createFakeExternalCanvas(128, 64, 0x55);
        const postTex = createCanvasTexture(pixiRender, postCanvas, { label: "post-map" });
        const postShaderDef = defineShader({
          name: "postMapReader",
          uniforms: {},
          fragment: "vec4 effect(vec2 uv) { return map(uv); }",
          wgsl: "fn effect(uv: vec2<f32>) -> vec4<f32> { return map(uv); }",
        });
        const shHandle = shaderHandle(assets, postShaderDef);
        yield* assets.whenLoaded();

        const cam = app.world.spawn();
        app.world.add(cam, PostShader, { shader: shHandle, map: postTex.handle });
        pixiRender.setViews([
          view2D({
            x: 0,
            y: 0,
            zoom: 1,
            rotation: 0,
            viewport: { x: 0, y: 0, width: 320, height: 180 },
            clearColor: 0,
            camera: cam,
          }),
        ]);

        pixiRender.frame(1, 0.016);
        expect(postTex.uploads).toBe(1);
        expect(postTex.dirty).toBe(false);

        // 2. Off-screen Sprite far outside viewport culling bounds MUST NOT mark its canvas visible or upload!
        const offscreenCanvas = createFakeExternalCanvas(64, 64, 0x77);
        const offscreenTex = createCanvasTexture(pixiRender, offscreenCanvas, {
          label: "offscreen",
        });
        const offEntity = app.world.spawn();
        addTransform(app.world, offEntity, { x: 50_000, y: 50_000 });
        app.world.add(offEntity, Sprite, { texture: offscreenTex.handle });
        app.step();
        pixiRender.frame(1, 0.016);
        expect(offscreenTex.uploads).toBe(0);
        expect(offscreenTex.dirty).toBe(true);

        // Moving the Sprite into the viewport triggers upload immediately.
        app.world.set(offEntity, Transform2D, { x: 0, y: 0 });
        app.step();
        pixiRender.frame(1, 0.016);
        expect(offscreenTex.uploads).toBe(1);

        // Resizing external canvas reports new logical size immediately via handle and render.textureSize.
        offscreenCanvas.resizeByCaller(128, 96, 0x99);
        markCanvasTextureDirty(offscreenTex);
        expect(offscreenTex.width).toBe(128);
        expect(offscreenTex.height).toBe(96);
        expect(pixiRender.textureSize(offscreenTex.handle)).toEqual({ width: 128, height: 96 });
        pixiRender.frame(1, 0.016);
        expect(offscreenTex.uploads).toBe(2);

        // 3. Disposing handles cleans up all stores and never falls back to Assets placeholders.
        postTex.dispose();
        offscreenTex.dispose();
        expect(pixiRender.textureSize(postTex.handle)).toBeUndefined();
        expect(pixiRender.textureSize(offscreenTex.handle)).toBeUndefined();
        expect(() => assets.status(postTex.handle)).toThrow();
        expect(() => assets.status(offscreenTex.handle)).toThrow();
        pixiRender.frame(1, 0.016);
        expect(pixiRender.textureSize(postTex.handle)).toBeUndefined();
      }),
    ),
  );
});

test("PixiRender keeps static atlas region handles disjoint from live canvas handles", async () => {
  await withHeadlessDomAdapter(
    () =>
      runTest(
        Effect.gen(function* () {
          const { basePlatform, platform } = createMockWebGPUPlatform({
            viewport: { width: 400, height: 450 },
            createCanvas: makeStagingCanvasFactory(),
            name: "wechat",
            loadImage: () =>
              Effect.succeed({
                source: { width: 64, height: 64 } as unknown as HTMLImageElement,
                width: 64,
                height: 64,
                close() {},
              }),
          });
          const { opened } = makeFakeRendererOpen();
          const { app, pixiRender } = yield* buildCanvasRenderApp({
            platform,
            basePlatform,
            backend: "webgl2",
            withUi: true,
            open: async () => ({ ...opened, backend: "webgl2" }),
          });
          const assets = app.get(Assets);

          // Bit-disjoint u32 handle partition: seq 218 (64x32) coexists with post-loaded image464221.png#xywh=0,0,16,16,
          // and disposing seq 218 strictly returns undefined without ever resolving back to static Assets.
          const batchCanvases = Array.from({ length: 219 }, (_, i) =>
            createCanvasTexture(
              pixiRender,
              i === 218 ? createFakeExternalCanvas(64, 32, 0x33) : { width: 16, height: 16 },
            ),
          );
          const live218 = batchCanvases[218]!;
          const live218Handle = live218.handle;
          expect(isCanvasTextureHandle(live218Handle)).toBe(true);

          const slice464221 = assets.texture("image464221.png#xywh=0,0,16,16");
          const atlasSlice = assets.texture("image523.png#xywh=0,0,16,16");
          yield* assets.whenLoaded([slice464221, atlasSlice]);
          expect(isCanvasTextureHandle(slice464221)).toBe(false);
          expect(slice464221).not.toBe(live218Handle);
          expect(pixiRender.textureSize(live218Handle)).toEqual({ width: 64, height: 32 });
          expect(pixiRender.textureSize(slice464221)).toEqual({ width: 16, height: 16 });
          expect(pixiRender.textureSize(atlasSlice)).toEqual({ width: 16, height: 16 });

          live218.dispose();
          expect(pixiRender.textureSize(live218Handle)).toBeUndefined();
          expect(
            (
              pixiRender as unknown as { syncContext: { textureOf(h: number): unknown } }
            ).syncContext.textureOf(live218Handle),
          ).toBeUndefined();
          expect(pixiRender.textureSize(slice464221)).toEqual({ width: 16, height: 16 });
          for (const c of batchCanvases) c.dispose();
        }),
      ),
    makeStagingDomOverrides(),
  );
});

test("PixiRender gates hidden sharedCanvas uploads across first frame and contextChange, and redraws UI once on reveal/resize", async () => {
  await withHeadlessDomAdapter(
    () =>
      runTest(
        Effect.gen(function* () {
          let stagingBlits = 0;
          const { basePlatform, platform } = createMockWebGPUPlatform({
            viewport: { width: 400, height: 450 },
            createCanvas: makeStagingCanvasFactory(() => {
              stagingBlits++;
            }),
            name: "wechat",
            loadImage: () =>
              Effect.succeed({
                source: { width: 64, height: 64 } as unknown as HTMLImageElement,
                width: 64,
                height: 64,
                close() {},
              }),
          });

          const { opened, glUploads } = makeFakeRendererOpen();
          const texSys = (opened.renderer as unknown as { texture: GlTextureSystem }).texture;
          // Simulate real Pixi container traversal binding visible Sprite/Mesh TextureSources during renderer.render.
          const bindVisibleSources = (c: Container): void => {
            if (!c.visible || !c.renderable || c.alpha <= 0) return;
            if ("texture" in c && (c.texture as Texture | null)?.source) {
              texSys.bind((c.texture as Texture).source);
            }
            if (c instanceof Mesh && c.shader) {
              for (const res of Object.values(c.shader.resources)) {
                if (res instanceof TextureSource) texSys.bind(res);
              }
            }
            for (const child of c.children) bindVisibleSources(child);
          };
          (
            opened.renderer as unknown as { render: (opts: { container?: Container }) => void }
          ).render = ({ container }) => {
            if (container) bindVisibleSources(container);
          };

          const { app, pixiRender } = yield* buildCanvasRenderApp({
            platform,
            basePlatform,
            backend: "webgl2",
            withUi: true,
            open: async () => ({ ...opened, backend: "webgl2" }),
          });
          const assets = app.get(Assets);
          const ui = app.get(UiApi);

          const slice464221 = assets.texture("image464221.png#xywh=0,0,16,16");
          const atlasSlice = assets.texture("image523.png#xywh=0,0,16,16");
          yield* assets.whenLoaded([slice464221, atlasSlice]);

          // WeChat sharedCanvas (900x450, width 300, height 300, pixelRatio 3 -> clamped to @2 = 600x600),
          // starting HIDDEN on frame 1!
          const sharedBacking = createFakeExternalCanvas(900, 450, 0x66);
          let modalVisible = false;
          const sharedTex = createCanvasTexture(pixiRender, sharedBacking, {
            width: 300,
            height: 300,
            pixelRatio: 3,
            maxPixelRatio: 2,
            sharedCanvas: true,
            isVisible: () => modalVisible,
          });
          expect(pixiRender.textureSize(slice464221)).toEqual({ width: 16, height: 16 });

          const spriteEntity = app.world.spawn();
          addTransform(app.world, spriteEntity, { x: 0, y: 0 });
          app.world.add(spriteEntity, Sprite, { texture: sharedTex.handle });

          let naturalNode!: UiNode;
          let fittedNode!: UiNode;
          let buttonNode!: UiNode;
          let uiFrameCalls = 0;
          let uiPlaceCalls = 0;
          let buttonPresses = 0;
          let inputPolls = 0;
          const origGetGamepads = basePlatform.input.getGamepads.bind(basePlatform.input);
          basePlatform.input.getGamepads = () => {
            inputPolls++;
            return origGetGamepads();
          };
          ui.onFrame(() => {
            uiFrameCalls++;
          });
          ui.onPlace(() => {
            uiPlaceCalls++;
          });
          ui.mount(
            () => {
              naturalNode = UiImage({
                src: sharedTex.handle,
                position: "absolute",
                left: 0,
                top: 0,
              });
              fittedNode = UiImage({
                src: sharedTex.handle,
                position: "absolute",
                left: 0,
                top: 320,
                width: 200,
                height: 100,
                fit: "contain",
              });
              buttonNode = UiBox({
                position: "absolute",
                left: 310,
                top: 10,
                width: 40,
                height: 30,
                onPress: () => {
                  buttonPresses++;
                },
              });
              return [naturalNode, fittedNode, buttonNode];
            },
            { safeArea: false },
          );

          app.step();
          glUploads.length = 0;
          stagingBlits = 0;
          uiFrameCalls = 0;
          uiPlaceCalls = 0;

          // First frame while hidden: ZERO GPU uploads and ZERO staging blits!
          app.frame(0.016);
          expect(uiFrameCalls).toBe(1);
          expect(uiPlaceCalls).toBe(1);
          expect(sharedTex.uploads).toBe(0);
          expect(sharedTex.dirty).toBe(true);
          expect(glUploads).toEqual([]);
          expect(stagingBlits).toBe(0);

          // Reveal modal: uploads ONCE via 6-arg sharedCanvasUploader, and external/Pixi dimensions & DPR match exact 300x300 @2!
          modalVisible = true;
          uiFrameCalls = 0;
          uiPlaceCalls = 0;
          app.frame(0.016);
          expect(uiFrameCalls).toBe(1);
          expect(uiPlaceCalls).toBe(1);
          expect(sharedTex.uploads).toBe(1);
          expect(sharedTex.dirty).toBe(false);
          expect(glUploads).toEqual([6]);
          expect(stagingBlits).toBe(1);

          const pixiTex = (
            pixiRender as unknown as { pixiCanvases: PixiCanvasTextureStore }
          ).pixiCanvases.get(sharedTex.handle)!;
          expect(sharedTex.width).toBe(300);
          expect(sharedTex.height).toBe(300);
          expect(sharedTex.pixelRatio).toBe(2);
          expect(pixiRender.textureSize(sharedTex.handle)).toEqual({ width: 300, height: 300 });
          expect(pixiTex.width).toBe(300);
          expect(pixiTex.height).toBe(300);
          expect(pixiTex.source.resolution).toBe(2);
          expect(pixiTex.source.pixelWidth).toBe(600);
          expect(pixiTex.source.pixelHeight).toBe(600);
          expect(ui.rectOf(naturalNode)).toEqual({ x: 0, y: 0, width: 300, height: 300 });

          // Hide modal again, resize backing canvas to 2:1 aspect (600x150 -> 200x100 logical @2), and simulate context rebuild:
          // MUST NOT upload while hidden!
          modalVisible = false;
          const stableHandleBefore = sharedTex.handle;
          sharedBacking.resizeByCaller(600, 150, 0xaa);
          markCanvasTextureDirty(sharedTex);
          (texSys as unknown as { contextChange(c: unknown): void }).contextChange(
            (opened.renderer as unknown as { gl: unknown }).gl,
          );
          glUploads.length = 0;
          stagingBlits = 0;

          app.frame(0.016);
          expect(sharedTex.uploads).toBe(1);
          expect(sharedTex.dirty).toBe(true);
          expect(glUploads).toEqual([]);
          expect(stagingBlits).toBe(0);

          // Reveal modal again + emit a UI click in the same frame:
          // uploads ONCE, UI relayouts/repaints to 200x100, and onFrame, onPlace & input ALL fire STRICTLY ONCE!
          modalVisible = true;
          uiFrameCalls = 0;
          uiPlaceCalls = 0;
          inputPolls = 0;
          buttonPresses = 0;
          const btnBox = ui.rectOf(buttonNode);
          basePlatform.input.emit({
            type: "pointerdown",
            id: 1,
            pointerType: "mouse",
            x: btnBox.x + 10,
            y: btnBox.y + 10,
            buttons: 1,
          });
          basePlatform.input.emit({
            type: "pointerup",
            id: 1,
            pointerType: "mouse",
            x: btnBox.x + 10,
            y: btnBox.y + 10,
            buttons: 0,
          });

          app.frame(0.016);
          expect(uiFrameCalls).toBe(1);
          expect(uiPlaceCalls).toBe(1);
          expect(inputPolls).toBe(1);
          expect(buttonPresses).toBe(1);
          expect(sharedTex.handle).toBe(stableHandleBefore);
          expect(sharedTex.uploads).toBe(2);
          expect(sharedTex.dirty).toBe(false);
          expect(glUploads).toEqual([6]);
          expect(pixiTex.width).toBe(200);
          expect(pixiTex.height).toBe(100);
          expect(pixiTex.source.resolution).toBe(2);
          expect(pixiTex.source.pixelWidth).toBe(400);
          expect(pixiTex.source.pixelHeight).toBe(200);
          expect(ui.rectOf(naturalNode)).toEqual({ x: 0, y: 0, width: 200, height: 100 });

          const uiViews = (
            pixiRender as unknown as {
              syncs: {
                views?: Map<UiNode, { parts: { image?: { shape?: { positions: Float32Array } } } }>;
              }[];
            }
          ).syncs.find((s) => s.views instanceof Map)?.views;
          const fittedPositions = Array.from(
            uiViews?.get(fittedNode)?.parts.image?.shape?.positions ?? [],
          );
          expect(fittedPositions).toEqual([0, 0, 200, 0, 200, 100, 0, 100]);

          sharedTex.dispose();
          expect(pixiRender.textureSize(slice464221)).toEqual({ width: 16, height: 16 });
          expect(pixiRender.textureSize(atlasSlice)).toEqual({ width: 16, height: 16 });
        }),
      ),
    makeStagingDomOverrides(),
  );
});

test("PixiCanvasTextureStore enforces exact lossless backing pixel dimensions when 2D staging is disabled", () => {
  // Matching backing pixels (600x600 for 300x300 @2) keep exact 300, 300, 2;
  // mismatched backing pixels (900x450 for 300x300 @2) explicitly throw instead of silently shrinking height to 150 @3!
  const noStageStore = new PixiCanvasTextureStore();
  const exactTex = noStageStore.create(
    98,
    { width: 600, height: 600 },
    300,
    300,
    2,
    "linear",
    true,
  );
  expect(exactTex.width).toBe(300);
  expect(exactTex.height).toBe(300);
  expect(exactTex.source.resolution).toBe(2);
  expect(exactTex.source.pixelWidth).toBe(600);
  expect(exactTex.source.pixelHeight).toBe(600);
  expect(() =>
    noStageStore.create(99, { width: 900, height: 450 }, 300, 300, 2, "linear", true),
  ).toThrow(/300x300 @2x/);
  noStageStore.disposeAll();
});

test("PixiRender pins exact integer backing pixelWidth/pixelHeight for fractional DPR before and after upload", async () => {
  await withHeadlessDomAdapter(
    () =>
      runTest(
        Effect.gen(function* () {
          const { basePlatform, platform } = createMockWebGPUPlatform({
            viewport: { width: 400, height: 450 },
            createCanvas: makeStagingCanvasFactory(),
            name: "wechat",
          });
          const { opened } = makeFakeRendererOpen();
          const { app, pixiRender } = yield* buildCanvasRenderApp({
            platform,
            basePlatform,
            backend: "webgl2",
            withUi: true,
            open: async () => ({ ...opened, backend: "webgl2" }),
          });

          const spriteEntity = app.world.spawn();
          addTransform(app.world, spriteEntity, { x: 0, y: 0 });
          app.world.add(spriteEntity, Sprite, { texture: 0 });

          // Fractional backing/DPR (151x151 backing, source DPR 3, max DPR 2) reports bit-identical
          // logical/pixel dimensions & DPR on both public CanvasTexture and Pixi CanvasSource (50.5x50.5 @2, 101x101 px).
          const fracCanvas = createFakeExternalCanvas(151, 151, 0x77);
          const fracTex = createCanvasTexture(pixiRender, fracCanvas, {
            pixelRatio: 3,
            maxPixelRatio: 2,
          });
          app.world.setField(spriteEntity, Sprite, "texture", fracTex.handle);
          app.step();
          app.frame(0.016);
          const canvasStore = (pixiRender as unknown as { pixiCanvases: PixiCanvasTextureStore })
            .pixiCanvases;
          const fracPixiTex = canvasStore.get(fracTex.handle)!;
          expect(fracTex.uploads).toBe(1);
          expect(fracTex.width).toBe(50.5);
          expect(fracTex.height).toBe(50.5);
          expect(fracTex.pixelRatio).toBe(2);
          expect(fracPixiTex.width).toBe(fracTex.width);
          expect(fracPixiTex.height).toBe(fracTex.height);
          expect(fracPixiTex.source.width).toBe(fracTex.width);
          expect(fracPixiTex.source.height).toBe(fracTex.height);
          expect(fracPixiTex.source.pixelWidth).toBe(101);
          expect(fracPixiTex.source.pixelHeight).toBe(101);
          expect(fracPixiTex.source.resolution).toBe(fracTex.pixelRatio);
          expect(pixiRender.textureSize(fracTex.handle)).toEqual({
            width: fracPixiTex.source.width,
            height: fracPixiTex.source.height,
          });
          fracTex.dispose();

          // 29x29 backing @1.1 DPR pins exact integer `pixelWidth === 29 && pixelHeight === 29`
          // on `CanvasSource` IMMEDIATELY at creation (before first upload) AND keeps exact 29x29 after first upload!
          const dpr11Canvas = createFakeExternalCanvas(29, 29, 0x99);
          const dpr11Tex = createCanvasTexture(pixiRender, dpr11Canvas, { pixelRatio: 1.1 });
          const dpr11Source = canvasStore.sourceOf(dpr11Tex.handle)!;
          const dpr11PixiTex = canvasStore.get(dpr11Tex.handle)!;

          // Before first upload (`uploads === 0`): must already be exact integer 29x29, not 28.999999999999996!
          expect(dpr11Tex.uploads).toBe(0);
          expect(dpr11Source.pixelWidth).toBe(29);
          expect(dpr11Source.pixelHeight).toBe(29);
          expect(dpr11Source.width).toBe(dpr11Tex.width);
          expect(dpr11Source.height).toBe(dpr11Tex.height);
          expect(dpr11PixiTex.width).toBe(dpr11Tex.width);
          expect(dpr11PixiTex.height).toBe(dpr11Tex.height);
          expect(dpr11Source.resolution).toBe(1.1);

          // First upload: remains exact integer 29x29 and bit-identical across layers.
          app.world.setField(spriteEntity, Sprite, "texture", dpr11Tex.handle);
          app.frame(0.016);
          expect(dpr11Tex.uploads).toBe(1);
          expect(dpr11Source.pixelWidth).toBe(29);
          expect(dpr11Source.pixelHeight).toBe(29);
          expect(dpr11Source.width).toBe(dpr11Tex.width);
          expect(dpr11Source.height).toBe(dpr11Tex.height);
          expect(dpr11PixiTex.width).toBe(dpr11Tex.width);
          expect(dpr11PixiTex.height).toBe(dpr11Tex.height);
          expect(dpr11Source.resolution).toBe(1.1);
          dpr11Tex.dispose();
        }),
      ),
    makeStagingDomOverrides(),
  );
});

test("Sprite at x = 500 uses latest pending CanvasTexture logical size for frustum culling and uploads/draws immediately on expansion from 16px to 1000px", async () => {
  await withHeadlessDomAdapter(() =>
    runTest(
      Effect.gen(function* () {
        const { platform } = createMockWebGPUPlatform();
        const { opened, glUploads } = makeFakeRendererOpen();
        let renderedVisibleSprites = 0;
        const countSprites = (c: Container): void => {
          if (!c.visible || !c.renderable || c.alpha <= 0) return;
          if ("anchor" in c && "texture" in c && Boolean(c.texture)) renderedVisibleSprites++;
          for (const child of c.children) countSprites(child);
        };
        (
          opened.renderer as unknown as { render: (opts: { container?: Container }) => void }
        ).render = ({ container }) => {
          if (container) countSprites(container);
        };

        const { app, pixiRender } = yield* buildCanvasRenderApp({
          platform,
          open: async () => opened,
        });

        // Viewport 320x180 centered at (0, 0) covers world x in [-160, 160].
        // A 16x16 Sprite at x = 500 lies well outside view (492 > 160 + margin) and is culled.
        const expandingCanvas = createFakeExternalCanvas(16, 16, 0x44);
        const liveTex = createCanvasTexture(pixiRender, expandingCanvas);
        const e = app.world.spawn();
        addTransform(app.world, e, { x: 500, y: 0 });
        app.world.add(e, Sprite, { texture: liveTex.handle });

        app.step();
        glUploads.length = 0;
        renderedVisibleSprites = 0;
        pixiRender.frame(1, 0.016);
        expect(liveTex.uploads).toBe(0);
        expect(glUploads.length).toBe(0);
        expect(renderedVisibleSprites).toBe(0);

        // Expand canvas to 1000x1000: from x = 500 with anchor 0.5, its left half reaches x = 0 inside the viewport!
        expandingCanvas.resizeByCaller(1000, 1000, 0x88);
        renderedVisibleSprites = 0;
        pixiRender.frame(1, 0.016);

        expect(liveTex.uploads).toBe(1);
        expect(liveTex.dirty).toBe(false);
        expect(glUploads.length).toBe(1);
        expect(renderedVisibleSprites).toBeGreaterThan(0);
        expect(pixiRender.drawnPartsOf(e).length).toBe(1);

        liveTex.dispose();
      }),
    ),
  );
});

test("WebGPU device loss / renderer replacement invalidates uploaded CanvasTextures and automatically re-uploads on the new renderer", async () => {
  (globalThis as unknown as { GPUTextureUsage?: Record<string, number> }).GPUTextureUsage ??= {
    COPY_SRC: 1,
    COPY_DST: 2,
    TEXTURE_BINDING: 4,
    STORAGE_BINDING: 8,
    RENDER_ATTACHMENT: 16,
    TRANSIENT_ATTACHMENT: 32,
  };

  await withHeadlessDomAdapter(() =>
    runTest(
      Effect.gen(function* () {
        const gpu1 = makeWebGPUOpen(501);
        const gpu2 = makeWebGPUOpen(502);
        let openCount = 0;

        const { platform } = createMockWebGPUPlatform();
        const { app, pixiRender } = yield* buildCanvasRenderApp({
          platform,
          open: async () => (openCount++ === 0 ? gpu1.opened : gpu2.opened),
        });

        const canvas = createFakeExternalCanvas(64, 64, 0x11);
        const liveTex = createCanvasTexture(pixiRender, canvas, { minUploadIntervalMs: 500 });
        const e = app.world.spawn();
        addTransform(app.world, e, { x: 0, y: 0 });
        app.world.add(e, Sprite, { texture: liveTex.handle });

        app.step();
        pixiRender.frame(1, 0.016);
        expect(liveTex.uploads).toBe(1);
        expect(liveTex.dirty).toBe(false);
        expect(gpu1.getCopies()).toBe(1);
        expect(gpu1.uploadedBytes).toEqual([0x11]);
        expect(gpu2.getCopies()).toBe(0);

        // Simulate WebGPU device loss -> PixiRender destroys gpu1 (setting gpu1.texture._renderer = null) and recovers onto gpu2.
        gpu1.triggerDeviceLost();
        yield* Effect.promise(() =>
          expect.poll(() => pixiRender.pixiRenderer === gpu2.opened.renderer).toBe(true),
        );
        expect(liveTex.dirty).toBe(true);
        expect(openCount).toBe(2);

        // First upload on new renderer (even within throttle window and without caller calling markDirty()).
        canvas.pixels.fill(0x22);
        pixiRender.frame(1, 0.016);
        expect(liveTex.uploads).toBe(2);
        expect(liveTex.dirty).toBe(false);
        expect(gpu2.getCopies()).toBe(1);
        expect(gpu2.uploadedBytes).toEqual([0x22]);
        expect(gpu1.getCopies()).toBe(1);

        // Second dirty upload on new renderer emits `source.emit("update", source)`:
        // retired gpu1 listener MUST have been cleanly unbound so `_renderer.gc` never throws, and gpu2 uploads a 2nd time!
        canvas.pixels.fill(0x33);
        markCanvasTextureDirty(liveTex);
        expect(() => pixiRender.frame(1, 0.6)).not.toThrow();
        expect(liveTex.uploads).toBe(3);
        expect(liveTex.dirty).toBe(false);
        expect(gpu2.getCopies()).toBe(2);
        expect(gpu2.uploadedBytes).toEqual([0x22, 0x33]);
        expect(gpu1.getCopies()).toBe(1);

        const source = (
          pixiRender as unknown as { pixiCanvases: PixiCanvasTextureStore }
        ).pixiCanvases.sourceOf(liveTex.handle)!;
        const gpuDataKeys = Object.keys(
          (source as unknown as { _gpuData: Record<string, unknown> })._gpuData,
        );
        expect(gpuDataKeys).toEqual(["502"]);

        liveTex.dispose();
      }),
    ),
  );
});
