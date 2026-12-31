import { buildApp, createApp, type AnyAppBuilder, type AnyPlugin, type App } from "@takten/core";
import { Assets, assetsPlugin } from "@takten/assets";
import {
  withAssetPaths,
  withCompressedTextures,
  type PublishedAssets,
} from "@takten/build/runtime";
import { Camera2D, cameraPlugin } from "@takten/camera";
import { graphics3D } from "@takten/graphics3d";
import { light2dPlugin } from "@takten/light2d";
import type { Heightfield3D } from "@takten/math";
import { Collider2D } from "@takten/physics2d";
import {
  downloadError,
  Platform,
  PlatformError,
  WasmError,
  type PlatformApi,
} from "@takten/platform";
import { defineLayers, Render, type GpuBackend, type Layers } from "@takten/render";
import { Sprite, spritePlugin } from "@takten/sprite";
import { addTransform, transformPlugin } from "@takten/transform";
import { Effect, Exit, Scope } from "effect";

import {
  pixiRender,
  type PixiRender,
  type PixiRenderOptions,
  type PixiSyncContext,
} from "../src/index";
import { imageAt, type Pixels } from "./images";

export const LAYERS = defineLayers("ground", "actors", "offscreen", {
  name: "ui",
  space: "screen",
});

/** What the runner asked for with `--webgpu`. */
export const BACKEND: GpuBackend = new URLSearchParams(location.search).has("webgpu")
  ? "webgpu"
  : "webgl2";

export interface SceneOptions {
  readonly particleCompute?: boolean;
  readonly graphics3D?: boolean | "presentation";
  readonly residency?: PixiRenderOptions["residency"];
  readonly vertexAnimations?: Readonly<Record<string, Uint8Array>>;
  readonly terrain?: Readonly<Record<string, Heightfield3D>>;
  readonly terrainMaterial?: import("@takten/render").SurfaceProgram;
  readonly maxEntities?: number;
  readonly seed?: number;
  readonly presentationEntities?: number;
  /** Default: `BACKEND`. */
  readonly backend?: GpuBackend;
  /** Default off: a scene that asks for WebGPU fails without it. */
  readonly fallback?: boolean;
  /** Instead of the browser's. */
  readonly gpu?: GPU;
  readonly layers?: Layers;
  readonly dpr?: number;
  readonly antialias?: boolean;
  readonly aa?: PixiRenderOptions["aa"];
  readonly contactShadows?: PixiRenderOptions["contactShadows"];
  readonly ssr?: PixiRenderOptions["ssr"];
  readonly ssil?: PixiRenderOptions["ssil"];
  readonly deband?: PixiRenderOptions["deband"];
  readonly spatialHdr?: boolean;
  readonly autoExposure?: PixiRenderOptions["autoExposure"];
  readonly colorGrade?: PixiRenderOptions["colorGrade"];
  readonly transparent?: boolean;
  readonly textureFilter?: "linear" | "nearest";
  /** Load images the way a published build does: from atlas pages. */
  readonly published?: PublishedAssets;
  /** Instead of `IMAGES`, e.g. for files that change. */
  readonly images?: (path: string) => Pixels | undefined;
  readonly plugins?: readonly AnyPlugin[];
  readonly platform?: Partial<PlatformApi>;
  /** Called right after the canvas is added, before the renderer opens it. */
  readonly early?: (canvas: HTMLCanvasElement) => void;
}

/** Files the runner serves: the build's output and shader files. */
const file = (path: string) => `/files/${path}`;

export async function fetchFile(path: string): Promise<Response> {
  const r = await fetch(file(path));
  if (!r.ok) throw new Error(`[pixels] ${path}: ${r.status}`);
  return r;
}

export function trackDevices(source = navigator.gpu) {
  const devices: GPUDevice[] = [];
  const gpu = {
    async requestAdapter(wanted?: GPURequestAdapterOptions) {
      const adapter = await source.requestAdapter(wanted);
      if (!adapter) return null;
      const request = adapter.requestDevice.bind(adapter);
      adapter.requestDevice = async (descriptor) => {
        const device = await request(descriptor);
        devices.push(device);
        return device;
      };
      return adapter;
    },
  } as GPU;
  return { devices, gpu };
}

export async function makeApp(width: number, height: number, options: SceneOptions = {}) {
  const { layers = LAYERS, dpr = 1, antialias = false, textureFilter = "linear" } = options;
  const { published, images = imageAt, plugins = [], backend = BACKEND } = options;
  let canvas = document.createElement("canvas");
  document.body.appendChild(canvas);
  options.early?.(canvas);
  const { devices, gpu } = trackDevices(options.gpu);
  let askedForWebGPU = 0;
  const viewport = {
    width,
    height,
    devicePixelRatio: dpr,
    safeArea: { top: 0, right: 0, bottom: 0, left: 0 },
    occluded: [],
  };
  const base = {
    name: "web",
    clock: {
      now: () => performance.now(),
      requestFrame: (cb: () => void) => requestAnimationFrame(cb),
      cancelFrame: (id: number) => cancelAnimationFrame(id),
    },
    input: {
      onEvent: () => () => {},
      getGamepads: () => [],
      getViewport: () => viewport,
    },
    getCanvas: () => canvas,
    createWebGL2(attributes: WebGLContextAttributes) {
      const context = canvas.getContext("webgl2", attributes);
      if (!context) throw new Error("[pixels] the canvas gave no WebGL2");
      return context;
    },
    get webGPU() {
      askedForWebGPU++;
      return {
        gpu,
        createContext() {
          const context = canvas.getContext("webgpu") as GPUCanvasContext | null;
          if (!context) throw new Error("[pixels] the canvas gave no WebGPU context");
          return context;
        },
        replaceCanvas() {
          const fresh = canvas.cloneNode() as HTMLCanvasElement;
          canvas.replaceWith(fresh);
          canvas = fresh;
          return fresh;
        },
      };
    },
    getViewport: () => viewport,
    onResize: () => () => {},
    createCanvas: (w: number, h: number) =>
      Object.assign(document.createElement("canvas"), { width: w, height: h }),
    loadFont: () => Effect.succeed(""),
    loadImage: (path: string) =>
      Effect.tryPromise({
        try: async () => {
          const pixels = images(path);
          if (pixels) {
            const { data, width: w, height: h } = pixels;
            const source = await createImageBitmap(new ImageData(data, w, h));
            return { width: w, height: h, source };
          }
          // As the platform of the web does: WebKit treats an element unlike a bitmap.
          const source = new Image();
          source.src = file(path);
          await source.decode();
          return { width: source.naturalWidth, height: source.naturalHeight, source };
        },
        catch: (cause) =>
          new PlatformError({
            detail: cause instanceof Error ? cause.message : String(cause),
            cause,
          }),
      }),
    fetchBytes: (path: string) =>
      Effect.tryPromise({
        try: async () => (await fetchFile(path)).bytes(),
        catch: (cause) => downloadError("network", String(cause), { cause }),
      }),
    fetchText: (path: string) =>
      Effect.tryPromise({
        try: async () => (await fetchFile(path)).text(),
        catch: (cause) => downloadError("network", String(cause), { cause }),
      }),
    loadWasm: (path: string, imports: WebAssembly.Imports) =>
      Effect.tryPromise({
        try: async () =>
          (await WebAssembly.instantiate(await (await fetch(path)).arrayBuffer(), imports))
            .instance,
        catch: (cause) =>
          new WasmError({
            path,
            detail: cause instanceof Error ? cause.message : String(cause),
            cause,
          }),
      }),
    ...options.platform,
  };
  const platform = published
    ? withCompressedTextures(
        withAssetPaths(base as unknown as PlatformApi, published),
        published.compressed ?? [],
      )
    : (base as unknown as PlatformApi);
  const gpuOptions =
    backend === "webgpu"
      ? {
          backend,
          particleCompute: options.particleCompute,
          ...(options.fallback && { fallback: "webgl2" as const }),
        }
      : { backend };
  const builder: AnyAppBuilder = createApp({
    maxEntities: options.maxEntities ?? 4096,
    seed: options.seed,
    presentationEntities: options.presentationEntities,
  })
    .use(transformPlugin)
    .use(assetsPlugin)
    .use(spritePlugin)
    .use(light2dPlugin)
    .use(cameraPlugin);
  if (options.graphics3D)
    builder.use(
      graphics3D({
        storage: options.graphics3D === true ? "simulation" : "presentation",
        terrain: options.terrain,
        vertexAnimations: options.vertexAnimations,
        terrainMaterial: options.terrainMaterial,
      }),
    );
  builder
    .use(
      pixiRender({
        layers,
        residency: options.residency,
        antialias,
        aa: options.aa,
        contactShadows: options.contactShadows,
        ssr: options.ssr,
        ssil: options.ssil,
        spatialHdr: options.spatialHdr,
        autoExposure: options.autoExposure,
        deband: options.deband,
        colorGrade: options.colorGrade,
        textureFilter,
        transparent: options.transparent,
        ...gpuOptions,
      }),
    )
    .component(Collider2D);
  for (const plugin of plugins) builder.use(plugin);
  const scope = Scope.makeUnsafe();
  let app: App;
  try {
    app = await Effect.runPromise(
      (buildApp(builder) as Effect.Effect<App, unknown, Platform | Scope.Scope>).pipe(
        Effect.provideService(Platform, platform),
        Scope.provide(scope),
      ),
    );
  } catch (error) {
    await Effect.runPromise(Scope.close(scope, Exit.fail(error)));
    throw error;
  }
  const { world } = app;
  const assets = app.get(Assets);
  const sprite = (
    path: string,
    x: number,
    y: number,
    w: number,
    h: number,
    layer = 0,
    extra: object = {},
  ) => {
    const e = world.spawn();
    const size = imageAt(path)?.width ?? 64;
    addTransform(world, e, { x, y, scaleX: w / size, scaleY: h / size });
    world.add(e, Sprite, { texture: assets.texture(path), layer, ...extra });
    return e;
  };
  const camera = world.spawn();
  addTransform(world, camera, { x: width / 2, y: height / 2 });
  world.add(camera, Camera2D, { clearColor: 0x000000 });
  return {
    app,
    world,
    assets,
    sprite,
    camera,
    ...deviceChecks(app, () => canvas, devices, width, height),
    render: app.get(Render),
    devices,
    get canvas() {
      return canvas;
    },
    /** How often the platform was asked for WebGPU. */
    get askedForWebGPU() {
      return askedForWebGPU;
    },
    frame: () => {
      app.stepN(1);
      app.frame(0);
    },
    dispose: () => void Effect.runFork(Scope.close(scope, Exit.void)),
  };
}

export type Scene = Awaited<ReturnType<typeof makeApp>>;

export function deviceChecks(
  app: App,
  getCanvas: () => HTMLCanvasElement,
  devices: GPUDevice[],
  width: number,
  height: number,
) {
  const drawsWith = app.get(Render) as PixiRender;
  let pixi!: PixiSyncContext;
  drawsWith.addSync((context) => {
    pixi = context;
    return { update() {}, dispose() {} };
  });
  const read = new OffscreenCanvas(width, height).getContext("2d", { willReadFrequently: true });
  if (!read) throw new Error("[pixels] no 2D context to read pixels with");
  return {
    pixi,
    /** Loses the WebGL context and gives it back, or destroys the WebGPU device; resolves when it draws again. */
    async loseGpu() {
      if (drawsWith.backend === "webgpu") {
        const before = pixi.renderer();
        devices.at(-1)?.destroy();
        const end = performance.now() + 10_000;
        while (pixi.renderer() === undefined || pixi.renderer() === before) {
          if (performance.now() > end) throw new Error("[pixels] no new renderer after 10 s");
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        return;
      }
      const canvas = getCanvas();
      const gl = canvas.getContext("webgl2") as WebGL2RenderingContext;
      const extension = gl.getExtension("WEBGL_lose_context") as WEBGL_lose_context;
      const event = (type: string) =>
        new Promise((resolve) => canvas.addEventListener(type, resolve, { once: true }));
      const lost = event("webglcontextlost");
      extension.loseContext();
      await lost;
      // It cannot be restored before the event has ended.
      await new Promise((resolve) => setTimeout(resolve, 50));
      const restored = event("webglcontextrestored");
      extension.restoreContext();
      await restored;
    },
    /** Average colour of the 3x3 pixels around a point of the last frame, 0 to 255. */
    async pixels(source: "screenshot" | "display" = "screenshot") {
      // Read in the drawing task when the first submitted frame itself is under test.
      // Render.screenshot() intentionally replays that frame.
      const png =
        source === "display"
          ? getCanvas().toDataURL("image/png")
          : await Effect.runPromise(app.get(Render).screenshot());
      const img = new Image();
      img.src = png;
      await img.decode();
      read.clearRect(0, 0, width, height);
      read.drawImage(img, 0, 0, width, height);
      const at = (x: number, y: number) => {
        const d = read.getImageData(x - 1, y - 1, 3, 3).data;
        const sum = [0, 0, 0];
        for (let i = 0; i < d.length; i += 4) {
          for (let k = 0; k < 3; k++) sum[k] = (sum[k] as number) + (d[i + k] as number);
        }
        return sum.map((v) => Math.round(v / 9));
      };
      return { at, png, all: () => read.getImageData(0, 0, width, height).data };
    },
  };
}
