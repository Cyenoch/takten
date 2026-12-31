import { ExternalSource, Texture, type WebGLRenderer as PixiRenderer } from "pixi.js";
import { FluidVolumes } from "../fields/volumeView";
import { volumeGL } from "../fields/volumeGL";
import {
  ClampToEdgeWrapping,
  FloatType,
  HalfFloatType,
  LessEqualDepth,
  RedFormat,
  UnsignedByteType,
  MirroredRepeatWrapping,
  Matrix3,
  RepeatWrapping,
  LinearFilter,
  LinearMipmapLinearFilter,
  LinearMipmapNearestFilter,
  NearestFilter,
  NearestMipmapLinearFilter,
  NearestMipmapNearestFilter,
  Vector2,
  Vector4,
  type IUniform,
  NoBlending,
  PCFShadowMap,
  ShaderMaterial,
  MeshStandardMaterial,
  WebGLRenderer,
  WebGLRenderTarget,
  type WebGLCubeRenderTarget,
  type Texture as ThreeTexture,
} from "three";
import { FullScreenQuad } from "three/addons/postprocessing/Pass.js";
import { WebGLContextLost, type RendererOptions } from "../device";
import { gpuCaps, webGLReversedDepth } from "../gpuCaps";
import { spatialDepthGLSL, spatialDepthTexture } from "./depth";
import { edgeShadowGL } from "./edgeShadow";
import { InkUniforms } from "./ink";
import { inkGL } from "./inkGL";
import { environmentFilterGL } from "./environmentGL";
import { environmentPassGL, supportsAerialVolumeGL } from "./environmentPassGL";
import { outlineGL } from "./outlinesGL";
import { surfaceSettings, surfaceUV, type DeviceProgram } from "./programs";
import { spatialDevice, toneMappings, type SpatialDevice } from "./device";
import { splitGL } from "./transparencyGL";
import { OpaquePyramid } from "./pyramid";
import { opaqueFilterGL } from "./pyramidGL";
import { framebufferSnapshot } from "./blend";
import { surfaceGL } from "./visibilityGL";
import { ScatteringPass } from "./scattering";
import { scatterFilterGL } from "./scatteringGL";
import { shadowPrograms } from "./casterPass";
import { interpolateMaskAlphaGL } from "./maskGL";
import { surfaceProgramsGL } from "./localLightsGL";
import { reflectionsGL } from "./reflectionsGL";
import { depthReducerGL } from "./hizGL";
import { SoftwareOcclusion } from "./occlusionGL";
import { planeGL } from "./waterGL";
import { ripplesGL } from "./ripplesGL";
import { indirectGL } from "./indirectGL";
import { opticsGL } from "./opticsGL";
import { DEBAND_GL } from "../postShaders";

declare const ENGINE_SPATIAL_SSR: boolean | undefined;
declare const ENGINE_SPATIAL_SSIL: boolean | undefined;
declare const ENGINE_RENDER_DEBUG: boolean | undefined;

/** Blit from the active draw attachment, including unresolved multisampled renderbuffers. */
function snapshotBlit(renderer: WebGLRenderer, target: WebGLRenderTarget, mask: number) {
  const gl = renderer.getContext() as WebGL2RenderingContext;
  const { state } = renderer;
  const { width, height } = target;
  renderer.setRenderTarget(target);
  const destination = state.getBoundFramebuffer(gl.DRAW_FRAMEBUFFER);
  if (!destination) {
    if (gl.isContextLost())
      throw new WebGLContextLost("WebGL2 context lost during spatial capture");
    throw new Error("[render-pixi] missing WebGL2 snapshot framebuffer");
  }
  return () => {
    const source = state.getBoundFramebuffer(gl.DRAW_FRAMEBUFFER);
    const read = state.getBoundFramebuffer(gl.READ_FRAMEBUFFER);
    state.bindFramebuffer(gl.READ_FRAMEBUFFER, source);
    state.bindFramebuffer(gl.DRAW_FRAMEBUFFER, destination);
    try {
      gl.blitFramebuffer(0, 0, width, height, 0, 0, width, height, mask, gl.NEAREST);
    } finally {
      state.bindFramebuffer(gl.DRAW_FRAMEBUFFER, source);
      state.bindFramebuffer(gl.READ_FRAMEBUFFER, read);
    }
  };
}

function attachment(gl: WebGL2RenderingContext): WebGLTexture {
  const texture: WebGLTexture | null = gl.getFramebufferAttachmentParameter(
    gl.FRAMEBUFFER,
    gl.COLOR_ATTACHMENT0,
    gl.FRAMEBUFFER_ATTACHMENT_OBJECT_NAME,
  );
  if (!texture || !gl.isTexture(texture)) {
    if (gl.isContextLost())
      throw new WebGLContextLost("WebGL2 context lost during attachment transfer");
    throw new Error("[render-pixi] missing resolved WebGL2 color attachment");
  }
  return texture;
}

export function createSpatialSampler(
  gl: { isContextLost(): boolean; createSampler(): WebGLSampler | null },
  storage: WebGLTexture | undefined,
) {
  const sampler = storage && gl.createSampler();
  if (storage && sampler) return { storage, sampler };
  if (gl.isContextLost())
    throw new WebGLContextLost("WebGL2 context lost during spatial sampler setup");
  throw new Error(
    storage
      ? "[render-pixi] cannot create WebGL2 spatial sampler"
      : "[render-pixi] missing WebGL2 spatial texture after upload",
  );
}

function resetUnpack(gl: WebGL2RenderingContext) {
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
  gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
  gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.BROWSER_DEFAULT_WEBGL);
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
}

// Loss can occur between the program count and any individual reflection query.
// Three dereferences null entries and Pixi caches the resulting empty uniform layout
// across restoration. Abort before either consumes an incomplete program.
function guardProgramQueries(gl: WebGL2RenderingContext) {
  const queries = ["getProgramParameter", "getActiveUniform", "getActiveAttrib"] as const;
  const restore = queries.map((key) => {
    const original = gl[key];
    const own = Object.getOwnPropertyDescriptor(gl, key);
    const query = (program: WebGLProgram, index: number) => {
      const value = original.call(gl, program, index);
      // KHR_parallel_shader_compile also polls getProgramParameter outside the frame.
      if (
        (key !== "getProgramParameter" ||
          index === gl.LINK_STATUS ||
          index === gl.ACTIVE_ATTRIBUTES ||
          index === gl.ACTIVE_UNIFORMS ||
          index === gl.ACTIVE_UNIFORM_BLOCKS) &&
        gl.isContextLost()
      )
        throw new WebGLContextLost(`WebGL2 context lost during ${key}`);
      return value;
    };
    gl[key] = query;
    return () => {
      if (gl[key] !== query) return;
      if (own) Object.defineProperty(gl, key, own);
      else Reflect.deleteProperty(gl, key);
    };
  });
  return () => {
    for (const reset of restore) reset();
  };
}

export function openSpatialGL(
  pixi: PixiRenderer,
  platform: RendererOptions["platform"],
  context: WebGL2RenderingContext,
  antialias: boolean,
): SpatialDevice {
  const canvas = platform.getCanvas();
  const samplers = new Map<WebGLTexture, { storage: WebGLTexture; sampler: WebGLSampler }>();
  const bound = new Map<number, WebGLSampler>();
  const parameters: Record<number, number> = {
    [ClampToEdgeWrapping]: context.CLAMP_TO_EDGE,
    [RepeatWrapping]: context.REPEAT,
    [MirroredRepeatWrapping]: context.MIRRORED_REPEAT,
    [LinearFilter]: context.LINEAR,
    [NearestFilter]: context.NEAREST,
    [LinearMipmapLinearFilter]: context.LINEAR_MIPMAP_LINEAR,
    [LinearMipmapNearestFilter]: context.LINEAR_MIPMAP_NEAREST,
    [NearestMipmapLinearFilter]: context.NEAREST_MIPMAP_LINEAR,
    [NearestMipmapNearestFilter]: context.NEAREST_MIPMAP_NEAREST,
  };
  let anisotropy: EXT_texture_filter_anisotropic | null;
  let detachSamplers: (() => void) | undefined;
  // Three r188 binds ExternalTexture.sourceTexture through WebGLState. Resolve
  // each binding to its storage and GL sampler before Three caches the handle.
  function installSamplers(renderer: WebGLRenderer) {
    const state = renderer.state;
    const bind = state.bindTexture;
    state.bindTexture = (target, handle, slot) => {
      const binding = samplers.get(handle);
      if (slot !== undefined) {
        const unit = slot - context.TEXTURE0;
        if (bound.get(unit) !== binding?.sampler) {
          context.bindSampler(unit, binding?.sampler ?? null);
          if (binding) bound.set(unit, binding.sampler);
          else bound.delete(unit);
        }
      }
      bind(target, binding?.storage ?? handle, slot);
    };
    return () => {
      state.bindTexture = bind;
      bound.clear();
    };
  }
  function open() {
    resetUnpack(context);
    anisotropy = context.getExtension("EXT_texture_filter_anisotropic");
    const renderer = new WebGLRenderer({
      canvas,
      context,
      antialias,
      premultipliedAlpha: true,
      reversedDepthBuffer: webGLReversedDepth(context, antialias),
    });
    // Three r188 removed PCFSoftShadowMap; PCFShadowMap uses 5-tap Vogel-disk + IGN filtering scaled by shadow.radius.
    renderer.shadowMap.type = PCFShadowMap;
    renderer.debug.onShaderError = (gl, program, vertex, fragment) => {
      if (gl.isContextLost()) throw new WebGLContextLost("WebGL2 context lost during shader link");
      const messages = [
        gl.getProgramInfoLog(program),
        gl.getShaderInfoLog(vertex),
        gl.getShaderInfoLog(fragment),
      ].filter(Boolean);
      // Stop before Three tries to bind an unlinked program on the shared context.
      const source = gl.getShaderSource(fragment) ?? "";
      const name = /^#define SHADER_NAME (.+)$/m.exec(source)?.[1];
      const line = /ERROR: \d+:(\d+)/.exec(gl.getShaderInfoLog(fragment) ?? "");
      const original =
        line && /\/\/ takten:(\d+.*)/.exec(source.split("\n")[Number(line[1]) - 1] ?? "");
      const location = name ? ` ${name}${original ? ":" + original[1] : ""}` : "";
      throw new Error("WebGL2 shader link failed" + location + ": " + messages.join("\n"));
    };
    renderer.resetState();
    return renderer;
  }
  let current: WebGLRenderer | undefined = open();
  function renderer() {
    if (!current) throw new Error("[render-pixi] WebGL2 context lost");
    return current;
  }
  const ink = new InkUniforms();
  const uniforms = {
    source: { value: null as ThreeTexture | null },
    decode: { value: false },
    deband: { value: true },
    dataMap: { value: false },
    associate: { value: false },
    tkToneMapping: { value: toneMappings.linear as number },
    linearOut: { value: false },
    tkCube: { value: null as ThreeTexture | null },
    tkStrength: { value: 0 },
    toneMappingExposure: { value: 1 },
    tkEdges: { value: null as ThreeTexture | null },
    tkEdgeDepth: { value: null as ThreeTexture | null },
    tkInkSurface: { value: null as ThreeTexture | null },
    tkInkColor: { value: ink.color },
    tkInkThresholds: { value: ink.thresholds },
    tkInkInverse: { value: ink.inverse },
    tkSeeds: { value: null as ThreeTexture | null },
    tkSelectedDepth: { value: null as ThreeTexture | null },
    tkSceneDepth: { value: null as ThreeTexture | null },
    tkPalette: { value: null as ThreeTexture | null },
  };
  const material = new ShaderMaterial({
    uniforms,
    blending: NoBlending,
    depthTest: false,
    depthWrite: false,
    toneMapped: false,
    vertexShader: `
varying vec2 vUV;
void main() {
  vUV = vec2(uv.x, 1.0 - uv.y);
  gl_Position = vec4(position.xy, 0.0, 1.0);
}`,
    fragmentShader: `precision highp float;
#include <tonemapping_pars_fragment>
varying vec2 vUV;
uniform sampler2D source;
uniform bool decode;
uniform bool deband;
${DEBAND_GL}
uniform bool dataMap;
uniform bool associate;
uniform int tkToneMapping;
uniform bool linearOut;
#ifdef TK_COLOR_GRADE
uniform highp sampler3D tkCube;
uniform float tkStrength;
#endif
#if defined(TK_EDGE_SHADOW) || defined(TK_SELECTION) || defined(TK_INK)
${spatialDepthGLSL}
#endif
#ifdef TK_EDGE_SHADOW
${edgeShadowGL}
#endif
#ifdef TK_INK
${inkGL}
#endif
#ifdef TK_SELECTION
${outlineGL}
#endif
void main() {
  vec4 c = texture2D(source, vUV);
#ifdef TK_EDGE_SHADOW
  c.rgb *= tkShadowFactor(vUV);
#endif
#ifdef TK_INK
  c.rgb = mix(c.rgb, tkInkColor.rgb * c.a, tkInkFactor(vUV) * tkInkColor.a);
#endif
  c = c.a > 0.0 ? vec4(c.rgb / c.a, c.a) : vec4(0.0);
  if (decode) {
    gl_FragColor = dataMap ? c : sRGBTransferEOTF(c);
    if (associate) gl_FragColor.rgb *= c.a;
    return;
  }
  float a = clamp(c.a, 0.0, 1.0);
  if (tkToneMapping == ${toneMappings.neutral}) c.rgb = NeutralToneMapping(c.rgb);
  else if (tkToneMapping == ${toneMappings.agx}) c.rgb = AgXToneMapping(c.rgb);
  else if (tkToneMapping == ${toneMappings.aces}) c.rgb = ACESFilmicToneMapping(c.rgb);
  else c.rgb = linearOut ? max(c.rgb, 0.0) * toneMappingExposure : LinearToneMapping(c.rgb);
#ifdef TK_COLOR_GRADE
  float size = float(textureSize(tkCube, 0).x);
  vec3 uvw = (clamp(c.rgb, 0.0, 1.0) * (size - 1.0) + 0.5) / size;
  c.rgb = mix(c.rgb, texture(tkCube, uvw).rgb, tkStrength);
#endif
#ifdef TK_SELECTION
  vec4 mapped = tkOutline(vUV, vec4(c.rgb * a, a));
  a = mapped.a;
  c.rgb = a > 0.0 ? mapped.rgb / a : vec3(0.0);
#endif
  gl_FragColor = vec4((linearOut ? c.rgb : sRGBTransferOETF(c).rgb) * a, a);
  if (deband && !linearOut) gl_FragColor = tkDeband(gl_FragColor, gl_FragCoord.xy, 1.0 / 255.0);
}`,
  });
  const quad = new FullScreenQuad(material);
  const split = splitGL(renderer);
  let reducer: ReturnType<typeof opaqueFilterGL> | undefined;
  const outputMaterials = new Map<number, ShaderMaterial>([[0, material]]);
  const lossListeners = new Set<() => void>();
  // r188's in-place restore leaves old GL disposal listeners on live geometries.
  // Retire that generation before the context becomes usable again.
  function lost(event: Event) {
    event.preventDefault();
    for (const release of lossListeners) release();
    device.restore();
    reducer?.dispose();
    reducer = undefined;
    split.dispose();
    current?.dispose();
    current = undefined;
  }
  const sampleCounts = new Map<number, Int32Array>();
  function counts(format: number) {
    let list = sampleCounts.get(format);
    if (!list) {
      const supported = context.getInternalformatParameter(
        context.RENDERBUFFER,
        format,
        context.SAMPLES,
      ) as Int32Array | null;
      if (!supported) throw new WebGLContextLost("WebGL2 sample counts unavailable");
      sampleCounts.set(format, (list = supported));
    }
    return list;
  }
  function restored() {
    sampleCounts.clear();
    current = open();
  }
  const device = spatialDevice<WebGLRenderTarget, WebGLCubeRenderTarget>({
    // On mini-game hosts the context can recover before the restore notification arrives.
    get available() {
      return current !== undefined && !context.isContextLost();
    },
    get crowd() {
      const { maxTextureSize, maxVertexTextures, maxAttributes } = renderer().capabilities;
      if (!maxVertexTextures) return;
      // Unfiltered RGBA32F fetch is core WebGL2. A restricted host can expose
      // only the half-float format used by Three's texture uploader.
      if (context.RGBA32F) return { maxTextureSize, maxAttributes, type: FloatType } as const;
      if (context.RGBA16F && context.HALF_FLOAT)
        return { maxTextureSize, maxAttributes, type: HalfFloatType } as const;
      return undefined;
    },
    get renderer() {
      return renderer();
    },
    pixi,
    onContextLoss(release) {
      lossListeners.add(release);
      return () => lossListeners.delete(release);
    },
    Target: WebGLRenderTarget,
    volumes: new FluidVolumes(volumeGL),
    createSurface: () => surfaceGL(renderer()),
    createPlane: planeGL,
    createRipples: () => ripplesGL(renderer()),
    createScattering: () => new ScatteringPass(scatterFilterGL(renderer())),
    createProgram: createSurfaceGL,
    createOptics: () => opticsGL(renderer()),
    createFilter: (halfFloat) => environmentFilterGL(renderer(), halfFloat),
    createEnvironmentPass: () => environmentPassGL(renderer()),
    supportsAerialVolume: () => supportsAerialVolumeGL(context),
    caps() {
      const maxTextureArrayLayers = context.getParameter(context.MAX_ARRAY_TEXTURE_LAYERS);
      if (maxTextureArrayLayers === null && context.isContextLost())
        throw new WebGLContextLost("WebGL2 context lost while querying texture limits");
      return {
        ...gpuCaps(pixi, platform.name, renderer().capabilities.reversedDepthBuffer),
        limits: {
          maxTextureDimension2D: renderer().capabilities.maxTextureSize,
          maxTextureArrayLayers,
        },
      };
    },
    samples: antialias ? 4 : 0,
    supportedSamples(requested, hdr, stencil) {
      const color = counts(hdr ? context.RGBA16F : context.RGBA8);
      const depth = counts(
        stencil
          ? context.DEPTH24_STENCIL8
          : renderer().capabilities.reversedDepthBuffer
            ? context.DEPTH_COMPONENT32F
            : context.DEPTH_COMPONENT24,
      );
      if (requested >= 4 && color.includes(4) && depth.includes(4)) return 4;
      return color.includes(2) && depth.includes(2) ? 2 : 0;
    },
    beginFrame() {},
    enter() {
      const current = renderer();
      current.resetState();
      // r188 resetState turns off clip control and forgets the logical clear value.
      if (current.capabilities.reversedDepthBuffer) {
        const { depth } = current.state.buffers;
        depth.setReversed(true);
        depth.setClear(1);
      }
    },
    leave() {
      if (!current) return;
      current.setRenderTarget(null);
      if (current.capabilities.reversedDepthBuffer) {
        const { depth } = current.state.buffers;
        depth.setReversed(false);
        depth.setFunc(LessEqualDepth);
      }
      for (const unit of bound.keys()) context.bindSampler(unit, null);
      bound.clear();
      // Pixi's render-target reset assumes that the context already clears to transparent black.
      context.clearColor(0, 0, 0, 0);
      resetUnpack(context);
      pixi.resetState();
    },
    bind: (target) => renderer().setRenderTarget(target),
    renderSplit: split.render,
    createDepthReducer: () => depthReducerGL(renderer()),
    createSoftwareOcclusion: () => new SoftwareOcclusion(),
    ...((typeof ENGINE_SPATIAL_SSR === "undefined" || ENGINE_SPATIAL_SSR) && {
      createReflections: () => reflectionsGL(renderer()),
    }),
    ...((typeof ENGINE_SPATIAL_SSIL === "undefined" ||
      ENGINE_SPATIAL_SSIL ||
      ENGINE_RENDER_DEBUG) && {
      createIndirect: () => indirectGL(renderer()),
    }),
    createDestination(linear) {
      const current = renderer();
      if (!linear.samples) return framebufferSnapshot(current, linear);
      const target = new WebGLRenderTarget(linear.width, linear.height, {
        type: linear.texture.type,
        depthBuffer: false,
      });
      try {
        const copy = snapshotBlit(current, target, context.COLOR_BUFFER_BIT);
        return { texture: target.texture, copy, dispose: () => target.dispose() };
      } catch (error) {
        target.dispose();
        throw error;
      }
    },
    createSnapshot(linear, color, depth, filter) {
      const { width, height } = linear;
      // WebGLRenderer r188 requires a color attachment even for depth-only targets.
      // Keep that attachment R8 and omit it from the blit.
      const target = new WebGLRenderTarget(width, height, {
        ...(color ? { type: linear.texture.type } : { type: UnsignedByteType, format: RedFormat }),
        ...(filter === "hardware" && { minFilter: LinearMipmapLinearFilter }),
        depthBuffer: depth,
        stencilBuffer: depth && linear.stencilBuffer,
        depthTexture: depth
          ? spatialDepthTexture(
              width,
              height,
              renderer().capabilities.reversedDepthBuffer,
              linear.stencilBuffer,
            )
          : null,
      });
      const current = renderer();
      const { state } = current;
      const gl = context;
      const pyramid =
        filter === "filtered" ? new OpaquePyramid(WebGLRenderTarget, target.texture) : undefined;
      try {
        const mask = (color ? gl.COLOR_BUFFER_BIT : 0) | (depth ? gl.DEPTH_BUFFER_BIT : 0);
        const copy = snapshotBlit(current, target, mask);
        // r188 builds empty mips during target setup. Enable them only after
        // allocation so the first blit below produces the first color pyramid.
        target.texture.generateMipmaps = filter === "hardware";
        const hardware = target.texture.generateMipmaps ? attachment(gl) : undefined;
        return {
          target,
          color,
          filter,
          pyramid,
          split: !!pyramid,
          copy(separate) {
            // The split opaque submission has already resolved its color attachment.
            const resolved = separate && !!linear.samples && !depth;
            try {
              if (resolved) current.copyTextureToTexture(linear.texture, target.texture);
              else copy();
              if (pyramid) pyramid.build((reducer ??= opaqueFilterGL(current)));
              else if (hardware && !resolved) {
                state.bindTexture(gl.TEXTURE_2D, hardware);
                gl.generateMipmap(gl.TEXTURE_2D);
                state.unbindTexture();
              }
              return !resolved && linear.samples ? 1 : 0;
            } finally {
              if (separate) current.setRenderTarget(linear);
            }
          },
        };
      } catch (error) {
        pyramid?.scratch.dispose();
        target.dispose();
        throw error;
      }
    },
    bindSampler(texture, owner) {
      const gl = context;
      const current = renderer();
      const { __webglTexture } = current.properties.get(owner) as {
        __webglTexture?: WebGLTexture;
      };
      const binding = createSpatialSampler(gl, __webglTexture);
      const { sampler } = binding;
      gl.samplerParameteri(sampler, gl.TEXTURE_WRAP_S, parameters[texture.wrapS]!);
      gl.samplerParameteri(sampler, gl.TEXTURE_WRAP_T, parameters[texture.wrapT]!);
      gl.samplerParameteri(sampler, gl.TEXTURE_MIN_FILTER, parameters[texture.minFilter]!);
      gl.samplerParameteri(sampler, gl.TEXTURE_MAG_FILTER, parameters[texture.magFilter]!);
      if (anisotropy && texture.anisotropy > 1)
        gl.samplerParameterf(sampler, anisotropy.TEXTURE_MAX_ANISOTROPY_EXT, texture.anisotropy);
      detachSamplers ??= installSamplers(current);
      // Only Three's state adapter sees this identity. GL always receives storage.
      texture.sourceTexture = binding;
      samplers.set(binding, binding);
      return {
        dispose() {
          samplers.delete(binding);
          gl.deleteSampler(sampler);
          if (!samplers.size) {
            detachSamplers?.();
            detachSamplers = undefined;
          }
        },
      };
    },
    publish({ width, height }) {
      const source = new ExternalSource({
        resource: attachment(context),
        renderer: pixi,
        width,
        height,
      });
      const texture = new Texture({ source });
      return { texture, update() {}, dispose: () => texture.destroy(true) };
    },
    borrow(texture) {
      // getGlSource initializes a missing image and returns a resolved texture even
      // when the owner is a render target. No temporary attachment is needed.
      const handle = pixi.texture.getGlSource(texture.source).texture;
      if (!handle) {
        if (context.isContextLost())
          throw new WebGLContextLost("WebGL2 source unavailable during spatial transfer");
        throw new Error("[render-pixi] missing WebGL2 texture for spatial transfer");
      }
      return handle;
    },
    decode(source, role) {
      quad.material = material;
      uniforms.source.value = source;
      uniforms.decode.value = true;
      uniforms.dataMap.value = role === "data";
      uniforms.associate.value = role === "premultiplied";
      quad.render(renderer());
    },
    encode(source, options, edges, selection, lines) {
      const key =
        Number(!!edges) +
        2 * Number(!!selection) +
        4 * Number(!!options.grade) +
        8 * Number(!!lines);
      let output = outputMaterials.get(key);
      if (!output) {
        output = new ShaderMaterial({
          uniforms,
          defines: {
            ...(options.grade && { TK_COLOR_GRADE: 1 }),
            ...(edges && { TK_EDGE_SHADOW: 1 }),
            ...(lines && { TK_INK: 1 }),
            ...(selection && { TK_SELECTION: 1 }),
          },
          vertexShader: material.vertexShader,
          fragmentShader: material.fragmentShader,
          blending: NoBlending,
          depthTest: false,
          depthWrite: false,
          toneMapped: false,
        });
        outputMaterials.set(key, output);
      }
      uniforms.tkCube.value = options.grade?.texture ?? null;
      uniforms.tkStrength.value = options.grade?.intensity ?? 0;
      uniforms.tkEdges.value = edges?.textures[1] ?? null;
      uniforms.tkEdgeDepth.value = (edges ?? lines?.surface)?.depthTexture ?? null;
      uniforms.tkInkSurface.value = lines?.surface.texture ?? null;
      if (lines) ink.update(lines);
      uniforms.tkSeeds.value = selection?.seeds ?? null;
      uniforms.tkSelectedDepth.value = selection?.selectedDepth ?? null;
      uniforms.tkSceneDepth.value = selection?.sceneDepth ?? null;
      uniforms.tkPalette.value = selection?.palette ?? null;
      quad.material = output;
      uniforms.source.value = source;
      uniforms.deband.value = options.deband !== false;
      uniforms.decode.value = false;
      uniforms.tkToneMapping.value = toneMappings[options.toneMapping];
      uniforms.linearOut.value = Boolean(options.linearOutput);
      uniforms.toneMappingExposure.value = options.exposure;
      quad.render(renderer());
    },
    dispose() {
      restoreQueries();
      reducer?.dispose();
      split.dispose();
      canvas.removeEventListener("webglcontextlost", lost);
      canvas.removeEventListener("webglcontextrestored", restored);
      quad.dispose();
      for (const output of outputMaterials.values()) output.dispose();
      current?.dispose();
      current = undefined;
      if (pixi.gl && !context.isContextLost()) pixi.resetState();
    },
  });
  const restoreQueries = guardProgramQueries(context);
  canvas.addEventListener("webglcontextlost", lost);
  canvas.addEventListener("webglcontextrestored", restored);
  return device;
}

export function createSurfaceGL(
  shader: DeviceProgram["shader"],
  vertexColors = false,
  uvChannel = 0,
): DeviceProgram {
  const size = new Vector2();
  const tint = new Vector4(1, 1, 1, 1);
  const uniforms: Record<string, IUniform> = {
    tkBaseTint: { value: tint },
    tkUvTransform: { value: new Matrix3() },
    tkCutoff: { value: 0 },
    tkOpaque: { value: false },
    tkEmissionScale: { value: 1 },
    uSize: { value: size },
    uTime: { value: 0 },
    tkColor: { value: null },
    tkDepth: { value: null },
    tkMap: { value: null },
    tkInverseProjection: { value: null },
  };
  if (shader.spatial.detail) uniforms.tkDetail = { value: null };
  if (shader.spatial.colorLod) uniforms.tkColorMaxLod = { value: 0 };
  if (shader.spatial.layers) uniforms.tkLayers = { value: null };
  const horizon = shader.spatial.horizon ? new Vector2() : undefined;
  if (horizon) uniforms.tkHorizonRange = { value: horizon };
  const fragment = shader.spatial.depth
    ? `precision highp float;\n${spatialDepthGLSL}${shader.fragment}`
    : shader.fragment;
  const names = Object.keys(shader.uniforms);
  for (const name of names) uniforms[name] = { value: null };
  const material =
    shader.lighting === "pbr"
      ? new MeshStandardMaterial({ name: shader.sourceFile, vertexColors })
      : new ShaderMaterial({
          ...surfaceSettings,
          name: shader.sourceFile,
          vertexColors,
          uniforms,
          vertexShader: `#include <common>
#include <morphtarget_pars_vertex>
#include <skinning_pars_vertex>
uniform vec4 tkBaseTint;
uniform mat3 tkUvTransform;
varying vec2 tkUv;
varying vec4 tkTint;
varying vec3 localPosition, tkNormal, tkView;
void main() {
  #include <beginnormal_vertex>
  #include <morphnormal_vertex>
  #include <skinbase_vertex>
  #include <skinnormal_vertex>
  #include <begin_vertex>
  #include <morphtarget_vertex>
  #include <skinning_vertex>
  tkTint = tkBaseTint;
  #ifdef USE_COLOR_ALPHA
    tkTint *= color;
  #elif defined(USE_COLOR)
    tkTint.rgb *= color;
  #endif
  tkUv = (tkUvTransform*vec3(uv,1.0)).xy;
  localPosition = transformed;
  tkNormal = normalMatrix * objectNormal;
  #include <project_vertex>
  tkView = mvPosition.xyz;
}`,
          fragmentShader:
            fragment +
            `
#ifdef USE_ALPHAHASH
varying vec3 vPosition;
#include <alphahash_pars_fragment>
#endif
uniform float tkCutoff;
uniform bool tkOpaque;
uniform vec4 tkBaseTint;
void main() {
  vec4 sampleColor = tkSurface();
  sampleColor.a = clamp(sampleColor.a, 0.0, 1.0);
  // Constant opacity can drift below the cutoff if routed through a varying.
  #if defined(USE_COLOR_ALPHA) && defined(USE_ALPHATEST)
    float tkOpacity = tkMaskAlpha(tkTint.a);
  #elif defined(USE_COLOR_ALPHA)
    float tkOpacity = tkTint.a;
  #else
    float tkOpacity = tkBaseTint.a;
  #endif
  ${shader.spatial.tint ? "" : "sampleColor.rgb *= tkTint.rgb;"}
  sampleColor.a *= tkOpacity;
  if (sampleColor.a < tkCutoff) discard;
  #ifdef USE_ALPHAHASH
    if(sampleColor.a < getAlphaHashThreshold(vPosition)) discard;
  #endif
  if (tkOpaque) {
    sampleColor.a = 1.0;
  } else {
    #ifdef PREMULTIPLIED_ALPHA
      sampleColor.rgb *= sampleColor.a;
    #else
      sampleColor.rgb *= tkOpacity;
    #endif
  }
  gl_FragColor = sampleColor;
}`,
        });
  if (material instanceof MeshStandardMaterial) {
    surfaceProgramsGL.add(material);
    const coord = uvChannel ? "uv" + uvChannel : "uv";
    if (uvChannel) material.defines = { ...material.defines, ["USE_UV" + uvChannel]: "" };
    material.customProgramCacheKey = () => shader.sourceHash + "/" + coord;
    material.onBeforeCompile = function (stage) {
      // A single glTF slot can span primitives with and without COLOR_0.
      // Match ShaderMaterial, WebGPU and the native default on every variant.
      if (vertexColors) Object.assign(this, { defaultAttributeValues: { color: [1, 1, 1] } });
      Object.assign(stage.uniforms, uniforms);
      stage.vertexShader =
        `uniform mat3 tkUvTransform;
        varying vec2 tkUv;
        varying vec3 localPosition,tkNormal,tkView;
      ` +
        stage.vertexShader.replace(
          "#include <project_vertex>",
          `#include <project_vertex>
        tkUv=(tkUvTransform*vec3(${coord},1.0)).xy;
        localPosition=transformed;
        tkNormal=transformedNormal; tkView=mvPosition.xyz;`,
        );
      const channels = shader.channels ?? [];
      const factors = channels.includes("materialFactors")
        ? "vec2 tkFactors=clamp(materialFactors(tkUv),0.0,1.0); roughnessFactor=tkFactors.x; metalnessFactor=tkFactors.y;"
        : "";
      const emission = channels.includes("emission")
        ? "totalEmissiveRadiance+=tkEmissionScale*max(emission(tkUv),vec3(0.0));"
        : "";
      const normal = channels.includes("tangentNormal")
        ? `
        vec3 tkN=normalize(tangentNormal(tkUv));
        #ifdef USE_TANGENT
          mat3 tkFrame=mat3(normalize(vTangent),normalize(vBitangent),normal);
          #ifdef DOUBLE_SIDED
            tkFrame[0]*=faceDirection;
            tkFrame[1]*=faceDirection;
          #endif
          normal=normalize(tkFrame*tkN);
        #else
        vec3 tkViewDx=dFdx(tkView),tkViewDy=dFdy(tkView);
        vec2 tkDu=dFdx(tkUv),tkDv=dFdy(tkUv);
        vec3 tkT=cross(tkViewDy,normal)*tkDu.x+cross(normal,tkViewDx)*tkDv.x;
        vec3 tkB=cross(tkViewDy,normal)*tkDu.y+cross(normal,tkViewDx)*tkDv.y;
        float tkLen=max(dot(tkT,tkT),dot(tkB,tkB));
        if(tkLen>1e-12){
          float tkInv=inversesqrt(tkLen);
          normal=normalize(mat3(tkT*tkInv,tkB*tkInv,normal)*tkN);
        }
        #endif
        `
        : "";
      stage.fragmentShader =
        fragment +
        "\nuniform vec4 tkBaseTint;\nuniform float tkEmissionScale;\n" +
        stage.fragmentShader
          .replace(
            "#include <color_fragment>",
            `#include <color_fragment>
          vec4 tkBase=tkSurface();
          #if !defined(PREMULTIPLIED_ALPHA) && !defined(OPAQUE)
            // Lighting operates on unassociated albedo, including metallic highlights.
            tkBase.rgb=tkBase.a>0.0?tkBase.rgb/tkBase.a:vec3(0.0);
          #endif
          diffuseColor*=vec4(max(tkBase.rgb,vec3(0.0)),clamp(tkBase.a,0.0,1.0))*tkBaseTint;`,
          )
          .replace(
            "#include <premultiplied_alpha_fragment>",
            `#ifndef OPAQUE
              gl_FragColor.rgb *= gl_FragColor.a;
            #endif`,
          )
          .replace(
            "#include <emissivemap_fragment>",
            `#include <emissivemap_fragment>
          ${factors} ${emission} ${normal}`,
          );
      interpolateMaskAlphaGL(stage, "vColor");
    };
  } else material.onBeforeCompile = (stage) => interpolateMaskAlphaGL(stage, "tkTint");
  shadowPrograms.set(material, { compile: material.onBeforeCompile, spatial: shader.spatial });
  return {
    shader,
    vertexColors,
    material,
    tint,
    horizon,
    update(values, map, detail, layers, sampling, imported) {
      surfaceUV(uniforms.tkUvTransform!.value, sampling, imported);
      if (material instanceof MeshStandardMaterial)
        uniforms.tkEmissionScale!.value = material.emissiveIntensity;
      uniforms.tkCutoff!.value = material.alphaTest;
      uniforms.tkOpaque!.value = !material.transparent;
      uniforms.uTime!.value = values.time;
      uniforms.tkMap!.value = map;
      if (uniforms.tkDetail) uniforms.tkDetail.value = detail;
      if (uniforms.tkLayers) uniforms.tkLayers.value = layers;
      for (const name of names) uniforms[name]!.value = values.uniforms[name];
    },
    bind(camera, width, height, capture) {
      size.set(width, height);
      uniforms.tkInverseProjection!.value = camera.projectionMatrixInverse;
      uniforms.tkColor!.value = capture?.texture;
      if (uniforms.tkColorMaxLod)
        uniforms.tkColorMaxLod.value = Math.max(0, capture!.texture.mipmaps.length - 1);
      uniforms.tkDepth!.value = capture?.depthTexture;
    },
  };
}
