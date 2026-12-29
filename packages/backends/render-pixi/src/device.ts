import { WebGL2Error, type PlatformApi as Platform } from "@takten/platform";
import type { GpuBackend } from "@takten/render";
import { Effect } from "effect";
import {
  GlProgram,
  WebGLRenderer,
  type Geometry,
  type Renderer,
  type Shader,
  type State,
  type Texture,
} from "pixi.js";

import { installBlendModes } from "./blend";
import { adaptToMiniGame, isMiniGame } from "./miniGame";
import type { SpatialDevice } from "./three/device";
import { yieldWarmupTask } from "./warmupTask";

declare const ENGINE_GRAPHICS3D: boolean | undefined;

/** The context disappeared inside a draw, before the browser dispatched its loss event. */
export class WebGLContextLost extends Error {}

interface ParallelShaderCompile {
  readonly COMPLETION_STATUS_KHR: number;
}

export interface WebGL2Warmup {
  compile(what: Drawable): Promise<void>;
  contextChange(): void;
  dispose(): void;
}

/**
 * Compiles and warms a WebGL2 `Drawable` without stalling the main thread when
 * `KHR_parallel_shader_compile` is supported, then performs a state-isolated `1x1` offscreen draw
 * so drivers finish backend PSO specialization before gameplay begins.
 */
export function createWebGL2Warmup(
  renderer: WebGLRenderer,
  gl: WebGL2RenderingContext,
): WebGL2Warmup {
  const parallelExtension = () =>
    typeof gl.getExtension === "function"
      ? (gl.getExtension("KHR_parallel_shader_compile") as ParallelShaderCompile | null)
      : null;
  let parallel = parallelExtension();

  let fbo: WebGLFramebuffer | null = null;
  let rb: WebGLRenderbuffer | null = null;
  let vao: WebGLVertexArrayObject | null = null;
  let vbo: WebGLBuffer | null = null;
  let ubo: WebGLBuffer | null = null;
  let uboCapacity = 0;
  let warmupReady = true;
  let disposed = false;
  let generation = 0;

  const isUnavailable = (): boolean =>
    disposed || !renderer.shader || (typeof gl.isContextLost === "function" && gl.isContextLost());

  const restoreProgram = (previous: WebGLProgram | null) => {
    // A program flagged for deletion remains current until warmup binds another one.
    gl.useProgram?.(previous && gl.isProgram(previous) ? previous : null);
  };

  const ensureWarmupUbo = (minBytes: number): WebGLBuffer | null => {
    if (typeof gl.createBuffer !== "function") return null;
    if (!ubo) {
      ubo = gl.createBuffer();
      if (!ubo) return null;
    }
    if (uboCapacity < minBytes) {
      const nextCap = Math.max(256, minBytes);
      gl.bindBuffer?.(gl.UNIFORM_BUFFER, ubo);
      gl.bufferData?.(gl.UNIFORM_BUFFER, new Uint8Array(nextCap), gl.STATIC_DRAW);
      uboCapacity = nextCap;
    }
    return ubo;
  };

  const ensureWarmupTargets = (): boolean => {
    if (!warmupReady) return false;
    if (fbo && rb && vao && vbo) return true;
    if (
      typeof gl.createFramebuffer !== "function" ||
      typeof gl.createRenderbuffer !== "function" ||
      typeof gl.createVertexArray !== "function" ||
      typeof gl.createBuffer !== "function" ||
      typeof gl.drawArrays !== "function"
    ) {
      warmupReady = false;
      return false;
    }
    const createdFbo = gl.createFramebuffer();
    const createdRb = gl.createRenderbuffer();
    const createdVao = gl.createVertexArray();
    const createdVbo = gl.createBuffer();
    if (!createdFbo || !createdRb || !createdVao || !createdVbo) {
      if (createdFbo) gl.deleteFramebuffer?.(createdFbo);
      if (createdRb) gl.deleteRenderbuffer?.(createdRb);
      if (createdVao) gl.deleteVertexArray?.(createdVao);
      if (createdVbo) gl.deleteBuffer?.(createdVbo);
      warmupReady = false;
      return false;
    }

    const prevFbo = gl.getParameter?.(gl.FRAMEBUFFER_BINDING) ?? null;
    const prevRb = gl.getParameter?.(gl.RENDERBUFFER_BINDING) ?? null;
    const prevArrayBuf = gl.getParameter?.(gl.ARRAY_BUFFER_BINDING) ?? null;
    try {
      gl.bindFramebuffer(gl.FRAMEBUFFER, createdFbo);
      gl.bindRenderbuffer(gl.RENDERBUFFER, createdRb);
      gl.renderbufferStorage(gl.RENDERBUFFER, gl.RGBA8, 1, 1);
      gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.RENDERBUFFER, createdRb);
      if (
        typeof gl.checkFramebufferStatus === "function" &&
        gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE
      ) {
        gl.deleteFramebuffer?.(createdFbo);
        gl.deleteRenderbuffer?.(createdRb);
        gl.deleteVertexArray?.(createdVao);
        gl.deleteBuffer?.(createdVbo);
        warmupReady = false;
        return false;
      }
      gl.bindBuffer(gl.ARRAY_BUFFER, createdVbo);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(256), gl.STATIC_DRAW);
      fbo = createdFbo;
      rb = createdRb;
      vao = createdVao;
      vbo = createdVbo;
      return true;
    } finally {
      gl.bindBuffer(gl.ARRAY_BUFFER, prevArrayBuf);
      gl.bindRenderbuffer(gl.RENDERBUFFER, prevRb);
      gl.bindFramebuffer(gl.FRAMEBUFFER, prevFbo);
    }
  };

  const parallelLink = async (program: GlProgram, gen: number): Promise<void> => {
    const shaderSys = renderer.shader as unknown as {
      _programDataHash?: Record<string, unknown>;
    };
    if (gen !== generation || shaderSys._programDataHash?.[program._key]) return;
    if (
      !parallel ||
      typeof program.vertex !== "string" ||
      typeof program.fragment !== "string" ||
      typeof gl.createShader !== "function" ||
      typeof gl.createProgram !== "function" ||
      typeof gl.getProgramParameter !== "function"
    ) {
      return;
    }

    const vert = gl.createShader(gl.VERTEX_SHADER);
    const frag = gl.createShader(gl.FRAGMENT_SHADER);
    const prog = gl.createProgram();
    if (!vert || !frag || !prog) {
      if (vert) gl.deleteShader?.(vert);
      if (frag) gl.deleteShader?.(frag);
      if (prog) gl.deleteProgram?.(prog);
      return;
    }

    gl.shaderSource(vert, program.vertex);
    gl.compileShader(vert);
    gl.shaderSource(frag, program.fragment);
    gl.compileShader(frag);
    gl.attachShader(prog, vert);
    gl.attachShader(prog, frag);
    if (program.transformFeedbackVaryings && typeof gl.transformFeedbackVaryings === "function") {
      gl.transformFeedbackVaryings(
        prog,
        program.transformFeedbackVaryings.names,
        program.transformFeedbackVaryings.bufferMode === "separate"
          ? gl.SEPARATE_ATTRIBS
          : gl.INTERLEAVED_ATTRIBS,
      );
    }
    gl.linkProgram(prog);

    while (!isUnavailable() && gen === generation) {
      if (gl.getProgramParameter(prog, parallel.COMPLETION_STATUS_KHR) !== false) break;
      await yieldWarmupTask();
    }

    // The restored context cannot delete objects from a prior generation.
    if (gen !== generation) return;
    if (isUnavailable() || shaderSys._programDataHash?.[program._key]) {
      gl.deleteProgram?.(prog);
      gl.deleteShader?.(vert);
      gl.deleteShader?.(frag);
      return;
    }

    // Adopt the already-linked WebGLProgram inside Pixi's synchronous generateProgram without re-linking.
    const origCreateShader = gl.createShader;
    const origShaderSource = gl.shaderSource;
    const origCompileShader = gl.compileShader;
    const origCreateProgram = gl.createProgram;
    const origAttachShader = gl.attachShader;
    const origLinkProgram = gl.linkProgram;
    const origTfv = gl.transformFeedbackVaryings;
    const hasOwn = (k: keyof WebGL2RenderingContext) => Object.hasOwn(gl, k);
    const own = {
      createShader: hasOwn("createShader"),
      shaderSource: hasOwn("shaderSource"),
      compileShader: hasOwn("compileShader"),
      createProgram: hasOwn("createProgram"),
      attachShader: hasOwn("attachShader"),
      linkProgram: hasOwn("linkProgram"),
      transformFeedbackVaryings: hasOwn("transformFeedbackVaryings"),
    };
    let adopted = false;
    let gaveVert = false;
    let gaveFrag = false;

    const glRecord = gl as unknown as Record<string, unknown>;
    glRecord["createShader"] = (type: number) => {
      if (type === gl.VERTEX_SHADER && !gaveVert) {
        gaveVert = true;
        return vert;
      }
      if (type === gl.FRAGMENT_SHADER && !gaveFrag) {
        gaveFrag = true;
        return frag;
      }
      return origCreateShader.call(gl, type);
    };
    glRecord["shaderSource"] = (s: WebGLShader, src: string) => {
      if (s === vert || s === frag) return;
      origShaderSource.call(gl, s, src);
    };
    glRecord["compileShader"] = (s: WebGLShader) => {
      if (s === vert || s === frag) return;
      origCompileShader.call(gl, s);
    };
    glRecord["createProgram"] = () => {
      if (!adopted) {
        adopted = true;
        return prog;
      }
      return origCreateProgram.call(gl);
    };
    glRecord["attachShader"] = (p: WebGLProgram, s: WebGLShader) => {
      if (p === prog) return;
      origAttachShader.call(gl, p, s);
    };
    glRecord["linkProgram"] = (p: WebGLProgram) => {
      if (p === prog) return;
      origLinkProgram.call(gl, p);
    };
    if (origTfv) {
      glRecord["transformFeedbackVaryings"] = (
        p: WebGLProgram,
        varyings: string[],
        mode: number,
      ) => {
        if (p === prog) return;
        origTfv.call(gl, p, varyings, mode);
      };
    }

    const prevProg = gl.getParameter?.(gl.CURRENT_PROGRAM) ?? null;
    try {
      renderer.shader.bind({ glProgram: program } as Shader, true);
    } finally {
      restoreProgram(prevProg);
      renderer.shader?.resetState?.();
      const restore = (k: keyof typeof own, orig: unknown) => {
        if (own[k]) glRecord[k] = orig;
        else delete glRecord[k];
      };
      restore("createShader", origCreateShader);
      restore("shaderSource", origShaderSource);
      restore("compileShader", origCompileShader);
      restore("createProgram", origCreateProgram);
      restore("attachShader", origAttachShader);
      restore("linkProgram", origLinkProgram);
      if (origTfv) restore("transformFeedbackVaryings", origTfv);
      if (!adopted) {
        gl.deleteProgram?.(prog);
        gl.deleteShader?.(vert);
        gl.deleteShader?.(frag);
      }
    }
  };

  const drawOneByOne = ({ shader, state }: Drawable): void => {
    if (!ensureWarmupTargets() || !fbo || !vao || !vbo) return;
    const prevFbo = gl.getParameter?.(gl.FRAMEBUFFER_BINDING) ?? null;
    const prevVp = gl.getParameter?.(gl.VIEWPORT) as Int32Array | null;
    const prevSc = gl.getParameter?.(gl.SCISSOR_BOX) as Int32Array | null;
    const prevScissor = gl.isEnabled?.(gl.SCISSOR_TEST) ?? false;
    const prevBlend = gl.isEnabled?.(gl.BLEND) ?? false;
    const prevDepthTest = gl.isEnabled?.(gl.DEPTH_TEST) ?? false;
    const prevDepthMask = (gl.getParameter?.(gl.DEPTH_WRITEMASK) as boolean | null) ?? true;
    const prevStencilTest = gl.isEnabled?.(gl.STENCIL_TEST) ?? false;
    const prevColorMask = gl.getParameter?.(gl.COLOR_WRITEMASK) as
      [boolean, boolean, boolean, boolean] | boolean[] | null;
    const prevProg = gl.getParameter?.(gl.CURRENT_PROGRAM) ?? null;
    const prevVao = gl.getParameter?.(gl.VERTEX_ARRAY_BINDING) ?? null;
    const prevArrayBuf = gl.getParameter?.(gl.ARRAY_BUFFER_BINDING) ?? null;
    const prevUniformBuf = gl.getParameter?.(gl.UNIFORM_BUFFER_BINDING) ?? null;

    const savedUbos: Array<{
      binding: number;
      buf: WebGLBuffer | null;
      start: number;
      size: number;
    }> = [];
    let uboGenericBound = false;

    try {
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.viewport(0, 0, 1, 1);
      gl.enable(gl.SCISSOR_TEST);
      gl.scissor(0, 0, 1, 1);

      renderer.shader.bind(shader, true);
      renderer.state?.set(state);
      gl.disable?.(gl.DEPTH_TEST);
      gl.depthMask?.(false);
      gl.disable?.(gl.STENCIL_TEST);
      gl.colorMask?.(true, true, true, true);

      const uniformBlocks = (
        shader.glProgram as unknown as {
          _uniformBlockData?: Record<string, { readonly binding?: number; readonly size?: number }>;
        }
      )._uniformBlockData;
      if (uniformBlocks && typeof gl.bindBufferBase === "function") {
        let maxUboSize = 0;
        const seenBindings = new Set<number>();
        for (const key in uniformBlocks) {
          const entry = uniformBlocks[key];
          const binding = entry?.binding;
          if (binding === undefined || binding < 0 || seenBindings.has(binding)) continue;
          seenBindings.add(binding);
          const size = entry?.size ?? 256;
          if (size > maxUboSize) maxUboSize = size;
          const prevBuf =
            (gl.getIndexedParameter?.(gl.UNIFORM_BUFFER_BINDING, binding) as WebGLBuffer | null) ??
            null;
          const prevStart =
            typeof gl.getIndexedParameter === "function"
              ? ((gl.getIndexedParameter(gl.UNIFORM_BUFFER_START, binding) as number | null) ?? 0)
              : 0;
          const prevSize =
            typeof gl.getIndexedParameter === "function"
              ? ((gl.getIndexedParameter(gl.UNIFORM_BUFFER_SIZE, binding) as number | null) ?? 0)
              : 0;
          savedUbos.push({ binding, buf: prevBuf, start: prevStart, size: prevSize });
        }
        if (savedUbos.length > 0) {
          const prevCap = uboCapacity;
          const warmupUbo = ensureWarmupUbo(maxUboSize);
          if (uboCapacity !== prevCap) uboGenericBound = true;
          if (warmupUbo) {
            for (let i = 0; i < savedUbos.length; i++) {
              gl.bindBufferBase(gl.UNIFORM_BUFFER, savedUbos[i]!.binding, warmupUbo);
            }
            uboGenericBound = true;
          }
        }
      }

      gl.bindVertexArray(vao);
      gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
      const attrs = (
        shader.glProgram as unknown as {
          _attributeData?: Record<string, { readonly location?: number }>;
        }
      )._attributeData;
      let boundAny = false;
      if (attrs) {
        for (const key in attrs) {
          const loc = attrs[key]?.location;
          if (loc === undefined || loc < 0) continue;
          boundAny = true;
          gl.enableVertexAttribArray(loc);
          gl.vertexAttribPointer(loc, 4, gl.FLOAT, false, 0, 0);
          gl.vertexAttribDivisor?.(loc, 0);
        }
      }
      if (!boundAny) {
        gl.enableVertexAttribArray(0);
        gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 0, 0);
        gl.vertexAttribDivisor?.(0, 0);
      }

      gl.drawArrays(gl.TRIANGLES, 0, 3);
    } finally {
      renderer.shader?.resetState?.();
      renderer.state?.resetState?.();
      renderer.geometry?.resetState?.();
      renderer.buffer?.resetState?.();
      renderer.renderTarget?.resetState?.();
      renderer.texture?.resetState?.();

      gl.bindVertexArray(prevVao);
      gl.bindBuffer(gl.ARRAY_BUFFER, prevArrayBuf);
      for (let i = 0; i < savedUbos.length; i++) {
        const entry = savedUbos[i]!;
        if (entry.buf && entry.size > 0 && typeof gl.bindBufferRange === "function") {
          gl.bindBufferRange(gl.UNIFORM_BUFFER, entry.binding, entry.buf, entry.start, entry.size);
        } else {
          gl.bindBufferBase?.(gl.UNIFORM_BUFFER, entry.binding, entry.buf);
        }
      }
      if (uboGenericBound) {
        gl.bindBuffer?.(gl.UNIFORM_BUFFER, prevUniformBuf as WebGLBuffer | null);
      }
      restoreProgram(prevProg);
      gl.bindFramebuffer(gl.FRAMEBUFFER, prevFbo);
      if (prevVp && prevVp.length === 4) {
        gl.viewport(
          prevVp[0] as number,
          prevVp[1] as number,
          prevVp[2] as number,
          prevVp[3] as number,
        );
      }
      if (prevSc && prevSc.length === 4) {
        gl.scissor(
          prevSc[0] as number,
          prevSc[1] as number,
          prevSc[2] as number,
          prevSc[3] as number,
        );
      }
      if (prevScissor) gl.enable(gl.SCISSOR_TEST);
      else gl.disable(gl.SCISSOR_TEST);
      if (prevBlend) gl.enable(gl.BLEND);
      else gl.disable(gl.BLEND);
      if (prevDepthTest) gl.enable?.(gl.DEPTH_TEST);
      else gl.disable?.(gl.DEPTH_TEST);
      gl.depthMask?.(prevDepthMask);
      if (prevStencilTest) gl.enable?.(gl.STENCIL_TEST);
      else gl.disable?.(gl.STENCIL_TEST);
      if (prevColorMask && prevColorMask.length === 4) {
        gl.colorMask?.(
          Boolean(prevColorMask[0]),
          Boolean(prevColorMask[1]),
          Boolean(prevColorMask[2]),
          Boolean(prevColorMask[3]),
        );
      }

      const stateSys = renderer.state as unknown as { stateId?: number } | undefined;
      if (stateSys && typeof stateSys.stateId === "number") {
        let id = stateSys.stateId;
        id = prevBlend ? id | (1 << 0) : id & ~(1 << 0);
        id = prevDepthTest ? id | (1 << 3) : id & ~(1 << 3);
        id = prevDepthMask ? id | (1 << 5) : id & ~(1 << 5);
        stateSys.stateId = id;
      }
    }
  };

  const forgetTargets = (): void => {
    fbo = null;
    rb = null;
    vao = null;
    vbo = null;
    ubo = null;
    uboCapacity = 0;
  };

  return {
    async compile(what: Drawable): Promise<void> {
      const gen = generation;
      if (isUnavailable()) return;
      try {
        await parallelLink(what.shader.glProgram, gen);
        if (isUnavailable() || gen !== generation) return;
        const prevProg = gl.getParameter?.(gl.CURRENT_PROGRAM) ?? null;
        try {
          renderer.shader.bind(what.shader, true);
        } finally {
          restoreProgram(prevProg);
          renderer.shader?.resetState?.();
        }
        drawOneByOne(what);
      } catch (cause) {
        // The restored context will compile its own programs.
        if (!(cause instanceof WebGLContextLost)) throw cause;
      }
    },
    contextChange(): void {
      generation++;
      forgetTargets();
      parallel = parallelExtension();
      warmupReady = true;
    },
    dispose(): void {
      disposed = true;
      if (fbo) gl.deleteFramebuffer?.(fbo);
      if (rb) gl.deleteRenderbuffer?.(rb);
      if (vao) gl.deleteVertexArray?.(vao);
      if (vbo) gl.deleteBuffer?.(vbo);
      if (ubo) gl.deleteBuffer?.(ubo);
      forgetTargets();
    },
  };
}

export interface RendererOptions {
  readonly transparent?: boolean;
  readonly particleCompute?: boolean;
  readonly graphics3D?: boolean;
  readonly platform: Pick<
    Platform,
    "name" | "clock" | "getCanvas" | "createWebGL2" | "webGPU" | "createCanvas" | "watchContext"
  >;
  readonly width: number;
  readonly height: number;
  readonly pixelRatio: number;
  readonly antialias: boolean;
}

/** What is drawn between `begin` and `end` reaches the GPU together. */
export interface FrameScope {
  begin(): void;
  end(): void;
}

/** What decides which code the GPU needs for a draw call. */
export interface Drawable {
  readonly geometry: Geometry;
  readonly shader: Shader;
  readonly state: State;
  /** Any with the format and samples of the one that is drawn into. */
  readonly target: Texture;
}

export interface OpenRenderer {
  readonly spatial?: SpatialDevice;
  readonly renderer: Renderer;
  readonly backend: GpuBackend;
  readonly readsAstc: boolean;
  /** Compiles what `what` needs, so that drawing it for the first time does not wait. Not within a frame. */
  readonly compile: (what: Drawable, current: () => boolean) => Promise<void>;
  /** Of WebGPU. */
  readonly device?: GPUDevice;
  /** Only WebGPU has submits. */
  readonly frameScope?: FrameScope;
}

export const commonOptions = ({
  transparent,
  platform,
  width,
  height,
  pixelRatio,
  antialias,
}: RendererOptions) => ({
  canvas: platform.getCanvas(),
  backgroundAlpha: transparent ? 0 : 1,
  width: Math.max(1, width),
  height: Math.max(1, height),
  resolution: pixelRatio,
  antialias,
  // Input belongs to the platform; without this Pixi adds its own pointer and accessibility handling.
  skipExtensionImports: true,
});

/** Opens WebGL2 and initialises Pixi's WebGLRenderer. Fails with the platform's `WebGL2Error`. */
export const openWebGL2 = (options: RendererOptions): Effect.Effect<OpenRenderer, WebGL2Error> =>
  Effect.gen(function* () {
    // Phones run mediump as fp16, which overflows on distances above 256 px.
    GlProgram.defaultOptions.preferredFragmentPrecision = "highp";
    // The platform knows why a device cannot draw. The attributes are those Pixi would ask for.
    const { platform } = options;
    let three: typeof import("./three/deviceGL") | undefined;
    if ((typeof ENGINE_GRAPHICS3D === "undefined" || ENGINE_GRAPHICS3D) && options.graphics3D) {
      three = yield* Effect.promise(() => import("./three/deviceGL"));
    }
    const context = yield* Effect.try({
      try: () =>
        platform.createWebGL2({
          alpha: options.transparent ?? false,
          antialias: options.antialias,
          depth: true,
          premultipliedAlpha: true,
          stencil: true,
        }),
      catch: (cause) => {
        if (cause instanceof WebGL2Error) return cause;
        throw cause;
      },
    });
    if (isMiniGame(platform.name)) adaptToMiniGame(platform, platform.getCanvas(), context);
    const readsAstc = context.getExtension("WEBGL_compressed_texture_astc") != null;
    const renderer = new WebGLRenderer();
    const spatial = three?.openSpatialGL(renderer, platform, context, options.antialias);
    const warmup = yield* Effect.gen(function* () {
      yield* Effect.uninterruptible(
        Effect.promise(() =>
          renderer.init({ ...commonOptions(options), context, preferWebGLVersion: 2 }),
        ),
      );
      installBlendModes(renderer);
      const warmup = createWebGL2Warmup(renderer, context);
      renderer.runners.contextChange?.add(warmup);
      renderer.runners.destroy?.add({ destroy: () => warmup.dispose() });
      return warmup;
    }).pipe(
      Effect.onError(() =>
        Effect.sync(() => {
          spatial?.dispose();
          if (renderer.context) delete renderer.context.extensions.loseContext;
          renderer.destroy({ removeView: false });
        }),
      ),
    );
    return {
      renderer,
      backend: "webgl2",
      readsAstc,
      compile: (what) => warmup.compile(what),
      ...(spatial && { spatial }),
    };
  });
