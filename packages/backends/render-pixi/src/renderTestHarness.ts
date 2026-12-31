import { Assets } from "@takten/assets";
import { CurrentApp, type Plugin } from "@takten/core";
import { Platform, type PlatformApi } from "@takten/platform";
import { headlessForTests } from "@takten/platform/testing";
import { DEFAULT_LAYERS, FRAME_ORDER, registerRenderComponents, Render } from "@takten/render";
import { Effect, Layer } from "effect";
import {
  BufferImageSource,
  DOMAdapter,
  GCSystem,
  GlUboSystem,
  Matrix,
  Rectangle,
  SystemRunner,
  Texture,
  type Geometry,
  type Renderer,
  type UniformGroup,
  type WebGLRenderer,
  type WebGPURenderer,
} from "pixi.js";

import { PixiRender, type PixiPlatform } from "./backend";
import type { OpenRenderer } from "./device";

export function withHeadlessDomAdapter<A>(
  run: () => A,
  overrides?: Partial<ReturnType<typeof DOMAdapter.get>>,
): A {
  const previous = DOMAdapter.get();
  DOMAdapter.set({
    ...previous,
    createCanvas: () => ({ getContext: () => null }) as unknown as HTMLCanvasElement,
    ...overrides,
  });
  const restore = () => DOMAdapter.set(previous);
  try {
    const out = run();
    if (out instanceof Promise) return out.finally(restore) as unknown as A;
    restore();
    return out;
  } catch (err) {
    restore();
    throw err;
  }
}

export function makeSolidTexture(tag = 1): Texture {
  return new Texture({
    source: new BufferImageSource({
      resource: new Uint8Array([tag & 0xff, 0, 0, 255]),
      width: 1,
      height: 1,
      format: "rgba8unorm",
    }),
  });
}

export interface MockRunner {
  readonly items: Array<Record<string, (...args: unknown[]) => void>>;
  add(item: Record<string, (...args: unknown[]) => void>): void;
  emit(...args: unknown[]): void;
}

export interface MockRunners {
  readonly contextChange: MockRunner;
  readonly prerender: MockRunner;
  readonly renderStart: MockRunner;
  readonly render: MockRunner;
  readonly renderEnd: MockRunner;
  readonly postrender: MockRunner;
  readonly destroy: MockRunner;
}

export function createMockRunners(): MockRunners {
  const make = (name: string): MockRunner => {
    const items: Array<Record<string, (...args: unknown[]) => void>> = [];
    return {
      items,
      add(item) {
        items.push(item);
      },
      emit(...args) {
        for (const item of items) item[name]?.(...args);
      },
    };
  };
  return {
    contextChange: make("contextChange"),
    prerender: make("prerender"),
    renderStart: make("renderStart"),
    render: make("render"),
    renderEnd: make("renderEnd"),
    postrender: make("postrender"),
    destroy: make("destroy"),
  };
}

export interface GlobalUniformEntry {
  worldTransformMatrix: Matrix;
  worldColor: number;
  offset: { x: number; y: number };
  projectionMatrix: Matrix;
  resolution: number[];
  bindGroup: Record<string, unknown>;
}

export function createMockGlobalUniforms(
  options: {
    readonly worldTransform?: Matrix;
    readonly projectionMatrix?: Matrix;
    readonly resolution?: readonly [number, number];
    readonly getResolution?: () => [number, number];
    readonly strictPop?: boolean;
  } = {},
) {
  const stack: GlobalUniformEntry[] = [
    {
      worldTransformMatrix: (options.worldTransform ?? new Matrix()).clone(),
      worldColor: 0xffffffff,
      offset: { x: 0, y: 0 },
      projectionMatrix: (options.projectionMatrix ?? new Matrix()).clone(),
      resolution: [...(options.resolution ?? [320, 180])],
      bindGroup: { root: true },
    },
  ];
  return {
    stack,
    get globalUniformData(): GlobalUniformEntry {
      return stack[stack.length - 1]!;
    },
    get bindGroup(): Record<string, unknown> {
      return stack[stack.length - 1]!.bindGroup;
    },
    push(opts: {
      worldTransformMatrix?: Matrix;
      worldColor?: number;
      offset?: { x: number; y: number };
    }) {
      const cur = stack[stack.length - 1]!;
      const res = options.getResolution ? options.getResolution() : cur.resolution;
      stack.push({
        worldTransformMatrix: opts.worldTransformMatrix ?? cur.worldTransformMatrix,
        worldColor: opts.worldColor ?? cur.worldColor,
        offset: opts.offset ?? cur.offset,
        projectionMatrix: options.projectionMatrix
          ? options.projectionMatrix.clone()
          : cur.projectionMatrix,
        resolution: res,
        bindGroup: {
          offset: opts.offset ?? cur.offset,
          worldColor: opts.worldColor ?? cur.worldColor,
        },
      });
    },
    pop() {
      if (stack.length <= 1) {
        if (options.strictPop) throw new Error("globalUniforms stack underflow");
        return;
      }
      stack.pop();
    },
  };
}

export interface MockWebGPUPlatformOptions {
  readonly viewport?: { readonly width: number; readonly height: number };
  readonly createCanvas?: NonNullable<Parameters<typeof headlessForTests>[0]>["createCanvas"];
  readonly name?: PixiPlatform["name"];
  readonly loadImage?: PixiPlatform["loadImage"];
}

export function createMockWebGPUPlatform(options: MockWebGPUPlatformOptions = {}) {
  const basePlatform = headlessForTests({
    viewport: options.viewport ?? { width: 320, height: 180 },
    ...(options.createCanvas ? { createCanvas: options.createCanvas } : {}),
  });
  let replacedCanvas = 0;
  const platform: PixiPlatform = Object.assign(Object.create(basePlatform) as PixiPlatform, {
    ...(options.name ? { name: options.name } : {}),
    ...(options.loadImage ? { loadImage: options.loadImage } : {}),
    webGPU: {
      gpu: {} as GPU,
      createContext: () => ({}) as GPUCanvasContext,
      replaceCanvas() {
        replacedCanvas++;
      },
    },
  });
  return {
    basePlatform,
    platform,
    getReplacedCanvas: () => replacedCanvas,
  };
}

export interface PixiRenderTestPluginOptions {
  readonly platform: PixiPlatform;
  readonly open: () => Promise<OpenRenderer>;
  readonly backend?: "webgpu" | "webgl2";
  readonly requires?: readonly string[];
  readonly providePlatform?: boolean;
  readonly withFrame?: boolean;
  readonly onCreated?: (render: PixiRender) => void;
}

export function makePixiRenderPlugin(
  options: PixiRenderTestPluginOptions,
): Plugin<never, Assets, Render | Platform> {
  const backend = options.backend ?? "webgpu";
  return {
    name: "render",
    ...(options.requires ? { requires: [...options.requires] } : {}),
    build(b) {
      registerRenderComponents(b);
      if (options.providePlatform) {
        b.provide(Platform, {
          backend: "headless",
          capabilities: { deterministic: true, rollback: true },
          layer: Layer.succeed(Platform, options.platform as unknown as PlatformApi),
        });
      }
      b.provide(Render, {
        backend,
        capabilities: { deterministic: true, rollback: true, presentationOnly: true },
        layer: Layer.effect(
          Render,
          Effect.gen(function* () {
            const app = yield* CurrentApp;
            const assets = yield* Assets;
            const built = yield* PixiRender.make(
              app,
              assets,
              options.platform,
              DEFAULT_LAYERS,
              { backend: "webgpu" },
              options.open,
            );
            options.onCreated?.(built);
            return built;
          }),
        ),
      });
      if (options.withFrame) {
        b.frame(
          "render.draw",
          (app) => {
            const bkd = app.get(Render) as PixiRender;
            return (frame) => bkd.frame(frame.alpha, frame.realDt);
          },
          FRAME_ORDER.draw,
        );
      }
    },
  };
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export interface MockWebGPUDeviceOptions {
  readonly supportsTimestampQuery?: boolean;
  readonly timestampDurationNs?: bigint;
  readonly createBuffer?: (desc: GPUBufferDescriptor) => unknown;
  readonly onCreateQuerySet?: () => void;
  readonly onDestroyQuerySet?: () => void;
  readonly onBeginRenderPass?: (descriptor: GPURenderPassDescriptor) => void;
  readonly onCreateCommandEncoder?: () => void;
  readonly onCopyExternalImage?: (src: { source?: { pixels?: Uint8Array } }) => void;
  readonly onDestroy?: () => void;
}

export function createMockWebGPUDevice(options: MockWebGPUDeviceOptions = {}) {
  const lost = createDeferred<GPUDeviceLostInfo>();
  const createdTimestampBuffers: Array<{ data: BigUint64Array; mapState: GPUBufferMapState }> = [];
  let recordedSlots = 0;
  const durationNs = options.timestampDurationNs ?? 500_000n;

  const device = {
    limits: { maxSampledTexturesPerShaderStage: 16, maxTextureDimension2D: 8192 },
    features: new Set(options.supportsTimestampQuery ? ["timestamp-query"] : []),
    extensions: {},
    lost: lost.promise,
    addEventListener() {},
    destroy() {
      options.onDestroy?.();
    },
    createRenderPipeline() {
      return {};
    },
    createTexture(desc?: { size?: { width: number; height: number } }) {
      return {
        width: desc?.size?.width ?? 1,
        height: desc?.size?.height ?? 1,
        createView: () => ({}),
        destroy() {},
      };
    },
    createSampler: () => ({}),
    createQuerySet({ count }: GPUQuerySetDescriptor) {
      options.onCreateQuerySet?.();
      return {
        type: "timestamp",
        count,
        destroy() {
          options.onDestroyQuerySet?.();
        },
      } as unknown as GPUQuerySet;
    },
    createBuffer(desc: GPUBufferDescriptor) {
      if (options.createBuffer) return options.createBuffer(desc) as GPUBuffer;
      const { size, usage } = desc;
      const buf = {
        size,
        usage,
        mapState: "unmapped" as GPUBufferMapState,
        data: new BigUint64Array(Math.max(2, Math.ceil(size / 8))),
        destroy() {},
        async mapAsync() {
          buf.mapState = "mapped";
          for (let s = 0; s < recordedSlots; s++) {
            const base = BigInt(s + 1) * 1_000_000n;
            buf.data[s * 2] = base;
            buf.data[s * 2 + 1] = base + durationNs;
          }
        },
        getMappedRange(_offset = 0, byteLength = size) {
          return buf.data.buffer.slice(0, byteLength);
        },
        unmap() {
          buf.mapState = "unmapped";
        },
      };
      if ((usage & 0x0001) !== 0) createdTimestampBuffers.push(buf);
      return buf as unknown as GPUBuffer;
    },
    createCommandEncoder() {
      options.onCreateCommandEncoder?.();
      return {
        beginRenderPass(descriptor: GPURenderPassDescriptor) {
          if (descriptor.timestampWrites) {
            const slot = Math.floor((descriptor.timestampWrites.endOfPassWriteIndex ?? 0) / 2) + 1;
            if (slot > recordedSlots) recordedSlots = slot;
          }
          options.onBeginRenderPass?.(descriptor);
          return {
            draw() {},
            drawIndexed() {},
            drawIndirect() {},
            drawIndexedIndirect() {},
            setStencilReference() {},
            setScissorRect() {},
            end() {},
          } as unknown as GPURenderPassEncoder;
        },
        copyBufferToBuffer() {},
        resolveQuerySet() {},
        finish() {
          return {} as GPUCommandBuffer;
        },
      } as unknown as GPUCommandEncoder;
    },
    queue: Object.create({
      submit() {},
      writeBuffer() {},
      writeTexture() {},
      copyExternalImageToTexture(src: { source?: { pixels?: Uint8Array } }) {
        options.onCopyExternalImage?.(src);
      },
    }),
  } as unknown as GPUDevice;

  return { device, lost, createdTimestampBuffers };
}

export function createMockOpenWebGPU(
  options: {
    readonly uid?: number;
    readonly width?: number;
    readonly height?: number;
    readonly render?: (opts: {
      readonly container?: { label?: string };
      readonly target?: unknown;
      readonly clear?: boolean;
      readonly clearColor?: readonly number[];
    }) => void;
  } = {},
) {
  const destroyed = { renderer: 0, bindGroup: 0, device: 0 };
  const { device, lost } = createMockWebGPUDevice({
    onDestroy: () => {
      destroyed.device++;
    },
  });
  const rootTex = new Texture({
    source: Texture.WHITE.source,
    frame: new Rectangle(0, 0, options.width ?? 320, options.height ?? 180),
  });
  const renderer = {
    name: "webgpu",
    type: 2,
    ...(options.uid !== undefined ? { uid: options.uid } : {}),
    runners: createMockRunners(),
    renderPipes: {},
    background: { color: 0, colorRgba: [0, 0, 0, 1] },
    view: { texture: rootTex },
    filter: {
      _globalFilterBindGroup: {
        destroy() {
          destroyed.bindGroup++;
        },
      },
    },
    resize() {},
    render(opts: {
      readonly container?: { label?: string };
      readonly target?: unknown;
      readonly clear?: boolean;
      readonly clearColor?: readonly number[];
    }) {
      options.render?.(opts);
    },
    destroy() {
      destroyed.renderer++;
    },
  } as unknown as Renderer;
  renderer.gc = new GCSystem(renderer);
  renderer.runners.postrender = new SystemRunner("postrender").add(renderer.gc);

  const opened: OpenRenderer = {
    renderer,
    backend: "webgpu",
    readsAstc: false,
    compile: async () => {},
    device,
  };
  return { opened, renderer, lost, destroyed };
}

export function createMockShadedWebGLRenderer() {
  const glUbo = new GlUboSystem();
  const draws: Array<{
    instanceCount: number;
    baseInstance: number;
    firstAttrOffset: number;
    uboDataSnapshot: Float32Array | undefined;
    uboUpdateBytes: number | undefined;
  }> = [];
  const glAttributes: Record<string, { location: number }> = {
    aMatrix: { location: 1 },
    aMove: { location: 2 },
    aSize: { location: 3 },
    aColor: { location: 4 },
    aFlash: { location: 5 },
    aUvMatrix: { location: 6 },
    aUvMove: { location: 7 },
    aUvLimits: { location: 8 },
    aTrimUv: { location: 9 },
    aTrimBounds: { location: 10 },
  };
  let boundShader: {
    resources?: Record<string, unknown>;
    glProgram: { _attributeData: Record<string, { location: number }> };
  } | null = null;
  let lastAttrOffset = 0;
  let lastBoundFloats: Float32Array | undefined;

  const renderer = {
    name: "webgl",
    tick: 1,
    runners: createMockRunners(),
    renderPipes: { batch: { break() {} } },
    globalUniforms: { bindGroup: {} },
    gl: {
      FLOAT: 0x1406,
      UNSIGNED_BYTE: 0x1401,
      vertexAttribPointer(
        loc: number,
        _size: number,
        _type: number,
        _norm: boolean,
        _stride: number,
        offset: number,
      ) {
        if (loc === 1) lastAttrOffset = offset;
      },
    },
    ubo: glUbo,
    buffer: {
      bind(buf: { data?: Float32Array }) {
        if (buf.data) lastBoundFloats = new Float32Array(buf.data);
      },
      updateBuffer() {},
    },
    shader: {
      bind(shader: {
        resources?: Record<string, unknown>;
        glProgram: { _attributeData: Record<string, { location: number }> };
      }) {
        boundShader = shader;
        shader.glProgram._attributeData = glAttributes;
        const uboGroup = shader.resources?.shadedInstanceParams as UniformGroup | undefined;
        if (uboGroup) glUbo.updateUniformGroup(uboGroup);
      },
      updateUniformGroup() {},
    },
    geometry: {
      // A draw that starts at another quad binds a geometry whose attributes begin there.
      bind(geometry?: Geometry) {
        let begin = Infinity;
        for (const attribute of Object.values(geometry?.attributes ?? {})) {
          if (!attribute.instance || (attribute.offset ?? 0) >= begin) continue;
          begin = attribute.offset ?? 0;
          const { data } = attribute.buffer;
          if (data) lastBoundFloats = new Float32Array(data as Float32Array);
        }
        if (begin !== Infinity) lastAttrOffset = begin;
      },
      draw(_topology: unknown, _size: unknown, _start: unknown, instanceCount: number) {
        const uboGroup = boundShader?.resources?.shadedInstanceParams as UniformGroup | undefined;
        const baseGroup = boundShader?.resources?.shadedBase as UniformGroup | undefined;
        const uboBuf = uboGroup?.buffer;
        draws.push({
          instanceCount,
          baseInstance: (baseGroup?.uniforms.uBaseInstance as number | undefined) ?? 0,
          firstAttrOffset: lastAttrOffset,
          uboDataSnapshot: uboBuf ? new Float32Array(uboBuf.data as Float32Array) : undefined,
          uboUpdateBytes: (uboBuf as unknown as { _updateSize?: number } | undefined)?._updateSize,
        });
      },
    },
    state: { set() {} },
  } as unknown as WebGLRenderer;

  return {
    renderer,
    draws,
    getLastBoundFloats: () => lastBoundFloats,
  };
}

export function createMockShadedWebGPURenderer() {
  const draws: Array<{
    instanceCount: number;
    firstInstance: number;
    storageFloats: Float32Array | undefined;
    storageUpdateBytes: number | undefined;
  }> = [];

  const renderer = {
    name: "webgpu",
    tick: 1,
    runners: createMockRunners(),
    renderPipes: { batch: { break() {} } },
    globalUniforms: { bindGroup: {} },
    encoder: {
      draw(opts: {
        shader: { resources?: Record<string, unknown> };
        instanceCount: number;
        firstInstance?: number;
      }) {
        const storage = opts.shader.resources?.uInstanceParams as
          { data: Float32Array; _updateSize?: number } | undefined;
        draws.push({
          instanceCount: opts.instanceCount,
          firstInstance: opts.firstInstance ?? 0,
          storageFloats: storage ? new Float32Array(storage.data) : undefined,
          storageUpdateBytes: storage?._updateSize,
        });
      },
    },
  } as unknown as WebGPURenderer;

  return { renderer, draws };
}
