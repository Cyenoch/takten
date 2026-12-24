import { Assets } from "@takten/assets";
import { CurrentApp, type Plugin } from "@takten/core";
import { Platform, type PlatformApi } from "@takten/platform";
import { headlessForTests } from "@takten/platform/testing";
import { DEFAULT_LAYERS, FRAME_ORDER, registerRenderComponents, Render } from "@takten/render";
import type { BitmapFont, BitmapGlyph } from "@takten/text";
import { Effect, Layer } from "effect";
import {
  BufferImageSource,
  Container,
  DOMAdapter,
  InstructionSet,
  Mesh,
  RenderLayer,
  Texture,
  TextureSource,
  type Geometry,
  type Renderer,
} from "pixi.js";

import { PixiRender, type PixiPlatform } from "./backend";
import { CanvasGroup, CanvasGroupPipe } from "./groupFade";
import { ensureNonPremultipliedTexture } from "./msdf";
import type { PixiTextOptions } from "./text";
import { UiBackdropBlurNode, UiBackdropBlurPipe } from "./uiBackdropBlur";
import { UiSdfNode, UiSdfPipe } from "./uiSdfPipe";
import { UiTextPipe, UiTextView } from "./uiTextPipe";

export function createMockCanvas(width = 1, height = 1): HTMLCanvasElement {
  const ctx = {
    font: "",
    fillStyle: "#ffffff",
    strokeStyle: "#000000",
    lineWidth: 1,
    textBaseline: "alphabetic",
    measureText: (ch: string) => ({
      width: Math.max(8, ch.length * 9),
      actualBoundingBoxLeft: 1,
      actualBoundingBoxRight: 9,
      actualBoundingBoxAscent: 10,
      actualBoundingBoxDescent: 3,
    }),
    fillText() {},
    strokeText() {},
    clearRect() {},
    drawImage() {},
    getImageData: (_x: number, _y: number, w: number, h: number) => ({
      width: w,
      height: h,
      data: new Uint8ClampedArray(w * h * 4).fill(180),
    }),
    createImageData: (w: number, h: number) => ({
      width: w,
      height: h,
      data: new Uint8ClampedArray(w * h * 4),
    }),
    putImageData() {},
  };
  return {
    width,
    height,
    getContext: (kind: string) => (kind === "2d" ? ctx : null),
  } as unknown as HTMLCanvasElement;
}

export const MSDF_FNT_SOURCE = [
  'info face="MTSDF-UI" size=24 bold=0 italic=0',
  "common lineHeight=28 base=20 scaleW=128 scaleH=128 pages=1 packed=0",
  'page id=0 file="ui_0.png"',
  "distanceField fieldType=mtsdf distanceRange=6",
  "chars count=95",
  ...Array.from(
    { length: 95 },
    (_, i) =>
      `char id=${32 + i} x=${(i % 8) * 14} y=${Math.floor(i / 8) * 10} width=12 height=14 xoffset=1 yoffset=2 xadvance=10 page=0 chnl=15`,
  ),
].join("\n");

export function withHeadlessDom<A>(run: () => A): Promise<A> | A {
  const prev = DOMAdapter.get();
  DOMAdapter.set({
    ...prev,
    createCanvas: createMockCanvas,
    getWebGLRenderingContext: () => class {} as unknown as typeof WebGLRenderingContext,
  });
  const restore = () => DOMAdapter.set(prev);
  try {
    const res = run();
    if (res instanceof Promise) return res.finally(restore);
    restore();
    return res;
  } catch (err) {
    restore();
    throw err;
  }
}

export interface RecordedDraw {
  readonly pipe: "uiSdf" | "uiText" | "uiBackdropBlur" | "canvasGroup" | "stencil" | "mesh";
  readonly instanceCount: number;
  readonly firstInstance: number;
  readonly instances?: Float32Array;
}

export interface UiTestRendererOptions {
  readonly uid?: number;
  readonly width?: number;
  readonly height?: number;
  readonly trackMasksAndGroups?: boolean;
  readonly renderOnFrame?: boolean;
}

function updateTransforms(c: Container, parentAlpha: number): void {
  if (!c.visible) return;
  const alpha = parentAlpha * c.alpha;
  const b = Math.round(alpha * 255);
  (c as unknown as { groupColorAlpha: number }).groupColorAlpha = ((b << 24) | 0xffffff) >>> 0;
  (c as unknown as { groupBlendMode: string }).groupBlendMode =
    c.blendMode === "inherit" ? "normal" : c.blendMode;
  c.updateLocalTransform();
  const parentGt = c.parent ? c.parent.groupTransform : undefined;
  if (parentGt) {
    c.groupTransform.copyFrom(parentGt).append(c.localTransform);
  } else {
    c.groupTransform.copyFrom(c.localTransform);
  }
  for (const child of c.children) updateTransforms(child, alpha);
}

export function collectOrderedLeaves(
  c: Container,
  out: Container[],
  currentLayer?: RenderLayer,
): void {
  if (!c.visible) return;
  if (c.parentRenderLayer && c.parentRenderLayer !== currentLayer) return;
  if (c instanceof RenderLayer) {
    for (const child of c.renderLayerChildren) collectOrderedLeaves(child, out, c);
    return;
  }
  if (c instanceof UiSdfNode || c instanceof UiTextView) {
    out.push(c);
    return;
  }
  for (const ch of c.children) collectOrderedLeaves(ch, out, currentLayer);
}

/** Where the instanced attributes of a geometry begin, in bytes: the first quad of a draw times the stride. */
function instancesBeginAt(geometry: Geometry | undefined): {
  offset: number;
  stride: number;
  buffer: unknown;
} {
  let found = { offset: Infinity, stride: 0, buffer: undefined as unknown };
  for (const attribute of Object.values(geometry?.attributes ?? {})) {
    if (!attribute.instance || (attribute.offset ?? 0) >= found.offset) continue;
    found = {
      offset: attribute.offset ?? 0,
      stride: attribute.stride ?? 0,
      buffer: attribute.buffer,
    };
  }
  return found.offset === Infinity ? { ...found, offset: 0 } : found;
}

export function createRecordingRenderer(
  backend: "webgl" | "webgpu",
  opts: UiTestRendererOptions = {},
): {
  readonly renderer: Renderer;
  readonly draws: RecordedDraw[];
  readonly sdfPipe: UiSdfPipe;
  readonly textPipe: UiTextPipe;
  readonly blurPipe: UiBackdropBlurPipe;
  renderUiRoot(stage: Container): void;
  resetCounts(): void;
} {
  const width = opts.width ?? 800;
  const height = opts.height ?? 600;
  const trackMasksAndGroups = opts.trackMasksAndGroups ?? false;
  const draws: RecordedDraw[] = [];
  let lastBoundBufferOffset = 0;
  let bound: Geometry | undefined;
  function instances(geometry: Geometry | undefined, first: number, count: number) {
    const { stride, buffer } = instancesBeginAt(geometry);
    const data = (buffer as { data?: Float32Array } | undefined)?.data;
    return data?.slice((first * stride) / 4, ((first + count) * stride) / 4);
  }

  const renderer = {
    uid: opts.uid ?? (backend === "webgpu" ? 2 : 1),
    name: backend,
    tick: 1,
    gl: {
      FLOAT: 0x1406,
      UNSIGNED_BYTE: 0x1401,
      getExtension: () => null,
      vertexAttribPointer: (
        loc: number,
        _size: number,
        _type: number,
        _norm: boolean,
        stride: number,
        offset: number,
      ) => {
        if (loc === 1) lastBoundBufferOffset = stride > 0 ? Math.round(offset / stride) : 0;
      },
    },
    buffer: {
      bind() {},
      updateBuffer() {},
    },
    shader: {
      bind() {},
      updateUniformGroup() {},
    },
    geometry: {
      // A draw that starts at another quad binds a geometry whose attributes begin there.
      bind(geometry?: Geometry) {
        bound = geometry;
        const { offset, stride } = instancesBeginAt(geometry);
        lastBoundBufferOffset = stride > 0 ? Math.round(offset / stride) : 0;
      },
      draw(_topo: unknown, _size?: unknown, _start?: unknown, instanceCount = 1) {
        draws.push({
          pipe: currentPipe,
          instanceCount,
          firstInstance: lastBoundBufferOffset,
          instances: instances(bound, lastBoundBufferOffset, instanceCount),
        });
      },
    },
    state: { set() {} },
    encoder: {
      draw(d: { geometry: Geometry; instanceCount?: number; firstInstance?: number }) {
        draws.push({
          pipe: currentPipe,
          instanceCount: d.instanceCount ?? 1,
          firstInstance: d.firstInstance ?? 0,
          instances: instances(d.geometry, d.firstInstance ?? 0, d.instanceCount ?? 1),
        });
      },
    },
    globalUniforms: {
      bindGroup: {},
      globalUniformData: {
        offset: { x: 0, y: 0 },
        worldTransformMatrix: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 },
        worldColor: 0xffffffff,
      },
      push() {},
      pop() {},
    },
    renderTarget: {
      viewport: { x: 0, y: 0, width, height },
      renderTarget: {
        isRoot: false,
        colorTexture: new TextureSource({ width, height }),
      },
      getBindState(out: Record<string, unknown>) {
        out.target = renderer.view.texture;
        out.frame = undefined;
        out.mipLevel = 0;
        out.layer = 0;
        out.flipY = false;
      },
      finishRenderPass() {},
      bind() {},
    },
    gc: { now: 1, addResource() {}, addResourceHash() {}, addCollection() {} },
    texture: { initSource() {}, managedTextures: [] },
    limits: { maxTextures: 16 },
    context: {
      webGLVersion: 2,
      extensions: {},
      supports: { nonPowOf2wrapping: true, nonPowOf2mipmaps: true },
    },
    runners: {
      renderEnd: { add() {} },
      contextChange: { add() {} },
    },
    background: { color: 0, colorRgba: [0, 0, 0, 1] },
    view: { texture: { source: { pixelWidth: width, pixelHeight: height, format: "rgba8unorm" } } },
    renderPipes: {} as Record<string, unknown>,
    resize() {},
    render() {},
    destroy() {},
  } as unknown as Renderer;

  let currentPipe: RecordedDraw["pipe"] = "uiSdf";
  const sdfPipe = new UiSdfPipe(renderer);
  const textPipe = new UiTextPipe(renderer);
  const blurPipe = new UiBackdropBlurPipe(renderer);
  // Populate glProgram._attributeData so WebGL2 beginAt binds instance attribute locations.
  (
    sdfPipe as unknown as {
      shader: { glProgram: { _attributeData: Record<string, { location: number }> } };
    }
  ).shader.glProgram._attributeData = {
    aMatrix: { location: 1 },
    aMove: { location: 2 },
    aQuadRect: { location: 3 },
  };
  (
    textPipe as unknown as {
      shader: { glProgram: { _attributeData: Record<string, { location: number }> } };
    }
  ).shader.glProgram._attributeData = {
    aMatrix: { location: 1 },
    aMove: { location: 2 },
  };

  const renderPipes = renderer.renderPipes as unknown as Record<string, unknown>;
  renderPipes.batch = { break() {} };
  renderPipes.uiSdf = sdfPipe;
  renderPipes.uiText = textPipe;
  renderPipes.uiBackdropBlur = blurPipe;
  const groups = trackMasksAndGroups ? new CanvasGroupPipe(renderer) : undefined;
  if (trackMasksAndGroups) {
    renderPipes.stencilMask = { execute() {} };
    renderPipes.canvasGroup = groups;
  }

  const instructionSet = new InstructionSet();

  const walkCollect = (c: Container, currentLayer?: RenderLayer): void => {
    if (!c.visible) return;
    if (c.parentRenderLayer && c.parentRenderLayer !== currentLayer) return;
    if (c instanceof RenderLayer) {
      for (const child of c.renderLayerChildren) walkCollect(child, c);
      return;
    }
    let activeCg: CanvasGroup | undefined;
    if (trackMasksAndGroups) {
      const effects = (c as unknown as { effects?: readonly unknown[] }).effects;
      if (effects) {
        for (const eff of effects) {
          if (eff instanceof CanvasGroup) activeCg = eff;
        }
      }
      if (activeCg) groups!.push(activeCg, c, instructionSet);
      if (c.mask) {
        instructionSet.add({ renderPipeId: "stencilMask", action: "pushMaskBegin" } as never);
      }
    }
    if (c instanceof UiSdfNode) {
      sdfPipe.addRenderable(c, instructionSet);
    } else if (c instanceof UiTextView) {
      textPipe.addRenderable(c, instructionSet);
    } else if (c instanceof UiBackdropBlurNode) {
      blurPipe.addRenderable(c, instructionSet);
    } else if (c instanceof Mesh) {
      instructionSet.add({
        renderPipeId: "mesh",
      } as unknown as InstructionSet["instructions"][number]);
    } else {
      for (const child of c.children) walkCollect(child, currentLayer);
    }
    if (trackMasksAndGroups) {
      if (activeCg) {
        groups!.pop(activeCg, c, instructionSet);
      }
      if (c.mask) {
        instructionSet.add({ renderPipeId: "stencilMask", action: "popMaskEnd" } as never);
      }
    }
  };

  const renderUiRoot = (stage: Container): void => {
    renderer.tick++;
    instructionSet.reset();
    updateTransforms(stage, 1);
    walkCollect(stage);
    for (let i = 0; i < instructionSet.instructionSize; i++) {
      const instr = instructionSet.instructions[i] as {
        renderPipeId?: string;
        action?: string;
        effect?: CanvasGroup;
      };
      if (!instr) continue;
      if (instr.renderPipeId === "uiSdf") {
        currentPipe = "uiSdf";
        sdfPipe.execute(instr as never);
      } else if (instr.renderPipeId === "uiText") {
        currentPipe = "uiText";
        textPipe.execute(instr as never);
      } else if (instr.renderPipeId === "uiBackdropBlur") {
        currentPipe = "uiBackdropBlur";
        blurPipe.execute(instr as never);
      } else if (instr.renderPipeId === "mesh") {
        draws.push({ pipe: "mesh", instanceCount: 1, firstInstance: 0 });
      } else if (trackMasksAndGroups && instr.renderPipeId === "stencilMask") {
        (renderPipes.stencilMask as { execute(arg: unknown): void }).execute(instr);
      } else if (trackMasksAndGroups && instr.renderPipeId === "canvasGroup" && instr.effect) {
        currentPipe = "canvasGroup";
        groups!.execute(instr as never);
      }
    }
    sdfPipe.renderEnd();
    textPipe.renderEnd();
    blurPipe.renderEnd();
  };

  if (opts.renderOnFrame) {
    renderer.render = ((renderOpts: { container?: Container }) => {
      const root = renderOpts?.container;
      if (!root || root.children.length === 0) return;
      renderUiRoot(root);
    }) as unknown as Renderer["render"];
  }

  return {
    renderer,
    draws,
    sdfPipe,
    textPipe,
    blurPipe,
    renderUiRoot,
    resetCounts() {
      draws.length = 0;
    },
  };
}

export function makeTestMsdfFont(): { font: BitmapFont; pageTexture: Texture } {
  const pageTexture = ensureNonPremultipliedTexture(
    new Texture({
      source: new BufferImageSource({
        resource: new Uint8Array(128 * 128 * 4).fill(128),
        width: 128,
        height: 128,
        format: "rgba8unorm",
        alphaMode: "no-premultiply-alpha",
        scaleMode: "linear",
      }),
    }),
  );
  const glyphs = new Map<string, BitmapGlyph>();
  for (let code = 32; code < 127; code++) {
    const ch = String.fromCharCode(code);
    glyphs.set(ch, {
      x: (code % 8) * 14,
      y: Math.floor(code / 8) * 14,
      width: 12,
      height: 14,
      offsetX: 1,
      offsetY: 2,
      advance: 10,
      page: 0,
    });
  }
  const font = {
    size: 24,
    base: 20,
    lineHeight: 28,
    pages: [1],
    glyphs,
    kernings: new Map(),
    field: { type: "mtsdf", range: 6 },
  } as unknown as BitmapFont;
  return { font, pageTexture };
}

export interface UiTestAppOptions extends UiTestRendererOptions {
  readonly viewportWidth?: number;
  readonly viewportHeight?: number;
  readonly imageSize?: number;
}

export function buildUiApp(
  backend: "webgl" | "webgpu",
  msdfFont?: { font: BitmapFont; pageTexture: Texture },
  textOptions?: PixiTextOptions,
  opts: UiTestAppOptions = {},
) {
  const viewportWidth = opts.viewportWidth ?? 1280;
  const viewportHeight = opts.viewportHeight ?? 720;
  const imageSize = opts.imageSize ?? 128;
  const basePlatform = headlessForTests({
    viewport: { width: viewportWidth, height: viewportHeight },
    createCanvas: createMockCanvas,
    readFile: async (path) => {
      if (path === "fonts/ui.fnt") return new TextEncoder().encode(MSDF_FNT_SOURCE);
      throw new Error(`missing ${path}`);
    },
  });
  const platform: PixiPlatform = Object.assign(Object.create(basePlatform) as PixiPlatform, {
    name: "web" as const,
    loadImage: () =>
      Effect.succeed({
        source: { width: imageSize, height: imageSize } as unknown as HTMLImageElement,
        width: imageSize,
        height: imageSize,
        close() {},
      }),
  });
  const rec = createRecordingRenderer(backend, opts);
  let pixiRender!: PixiRender;
  const renderPlugin: Plugin<never, never, Render | Platform> = {
    name: "render",
    build(b) {
      registerRenderComponents(b);
      b.provide(Platform, {
        backend: "headless",
        capabilities: { deterministic: true, rollback: true },
        layer: Layer.succeed(Platform, platform as unknown as PlatformApi),
      });
      b.provide(Render, {
        backend: backend === "webgpu" ? "webgpu" : "webgl2",
        capabilities: { deterministic: true, rollback: true, presentationOnly: true },
        layer: Layer.effect(
          Render,
          Effect.gen(function* () {
            const app = yield* CurrentApp;
            const assets = yield* Assets;
            pixiRender = yield* PixiRender.make(
              app,
              assets,
              platform,
              DEFAULT_LAYERS,
              { backend: "webgpu" },
              async () => ({
                renderer: rec.renderer,
                backend: backend === "webgpu" ? "webgpu" : "webgl2",
                readsAstc: false,
                compile: async () => {},
              }),
            );
            // Replace opened renderer with our recording renderer for direct pipe execution.
            (pixiRender as unknown as { renderer: Renderer }).renderer = rec.renderer;
            return pixiRender;
          }),
        ),
      });
      b.frame(
        "render.draw",
        (app) => {
          const bkd = app.get(Render) as PixiRender;
          return (frame) => bkd.frame(frame.alpha, frame.realDt);
        },
        FRAME_ORDER.draw,
      );
    },
  };

  const textureOf = msdfFont
    ? (handle: number) => (handle === 1 ? msdfFont.pageTexture : undefined)
    : undefined;

  return {
    rec,
    basePlatform,
    renderPlugin,
    textureOf,
    getPixiRender: () => pixiRender,
    textOptions,
  };
}
