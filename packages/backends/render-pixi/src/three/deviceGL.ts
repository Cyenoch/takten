import { ExternalSource, Texture, type WebGLRenderer as PixiRenderer } from "pixi.js";
import {
  ClampToEdgeWrapping,
  MirroredRepeatWrapping,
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
  PMREMGenerator,
  ShaderMaterial,
  MeshStandardMaterial,
  WebGLRenderer,
  WebGLRenderTarget,
  type WebGLCubeRenderTarget,
  type Texture as ThreeTexture,
} from "three";
import { FullScreenQuad } from "three/addons/postprocessing/Pass.js";
import { WebGLContextLost, type RendererOptions } from "../device";
import { gpuCaps } from "../gpuCaps";
import { surfaceSettings, type DeviceProgram } from "./programs";
import { spatialDevice, type SpatialDevice } from "./device";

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

export function createModelSampler(
  gl: { isContextLost(): boolean; createSampler(): WebGLSampler | null },
  storage: WebGLTexture | undefined,
) {
  const sampler = storage && gl.createSampler();
  if (storage && sampler) return { storage, sampler };
  if (gl.isContextLost())
    throw new WebGLContextLost("WebGL2 context lost during model sampler setup");
  throw new Error(
    storage
      ? "[render-pixi] cannot create WebGL2 model sampler"
      : "[render-pixi] missing WebGL2 model texture after upload",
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
    const renderer = new WebGLRenderer({ canvas, context, antialias, premultipliedAlpha: true });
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
  const uniforms = {
    source: { value: null as ThreeTexture | null },
    decode: { value: false },
    dataMap: { value: false },
    associate: { value: false },
    filmic: { value: false },
    linearOut: { value: false },
    toneMappingExposure: { value: 1 },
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
uniform bool dataMap;
uniform bool associate;
uniform bool filmic;
uniform bool linearOut;
void main() {
  vec4 c = texture2D(source, vUV);
  if (c.a <= 0.0) {
    gl_FragColor = vec4(0.0);
    return;
  }
  c.rgb /= c.a;
  float a = clamp(c.a, 0.0, 1.0);
  if (decode) {
    gl_FragColor = dataMap ? c : sRGBTransferEOTF(c);
    if (associate) gl_FragColor.rgb *= c.a;
  } else if (linearOut) {
    c.rgb = filmic ? ACESFilmicToneMapping(c.rgb) : max(c.rgb, 0.0) * toneMappingExposure;
    gl_FragColor = vec4(c.rgb * a, a);
  } else {
    c.rgb = filmic ? ACESFilmicToneMapping(c.rgb) : LinearToneMapping(c.rgb);
    gl_FragColor = vec4(sRGBTransferOETF(c).rgb * a, a);
  }
}`,
  });
  const quad = new FullScreenQuad(material);
  const lossListeners = new Set<() => void>();
  // r188's in-place restore leaves old GL disposal listeners on live geometries.
  // Retire that generation before the context becomes usable again.
  function lost(event: Event) {
    event.preventDefault();
    for (const release of lossListeners) release();
    device.restore();
    current?.dispose();
    current = undefined;
  }
  function restored() {
    current = open();
  }
  const device = spatialDevice<WebGLRenderTarget, WebGLCubeRenderTarget>({
    // On mini-game hosts the context can recover before the restore notification arrives.
    get available() {
      return current !== undefined && !context.isContextLost();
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
    createProgram: createSurfaceGL,
    createFilter: () => new PMREMGenerator(renderer()),
    caps: () => gpuCaps(pixi, platform.name),
    samples: antialias ? 4 : 0,
    beginFrame() {},
    enter() {
      renderer().resetState();
    },
    leave() {
      if (!current) return;
      current.setRenderTarget(null);
      for (const unit of bound.keys()) context.bindSampler(unit, null);
      bound.clear();
      // Pixi's render-target reset assumes that the context already clears to transparent black.
      context.clearColor(0, 0, 0, 0);
      resetUnpack(context);
      pixi.resetState();
    },
    bind: (target) => renderer().setRenderTarget(target),
    bindSampler(texture, owner) {
      const gl = context;
      const current = renderer();
      const { __webglTexture } = current.properties.get(owner) as {
        __webglTexture?: WebGLTexture;
      };
      const binding = createModelSampler(gl, __webglTexture);
      const { sampler } = binding;
      const parameters: Record<number, number> = {
        [ClampToEdgeWrapping]: gl.CLAMP_TO_EDGE,
        [RepeatWrapping]: gl.REPEAT,
        [MirroredRepeatWrapping]: gl.MIRRORED_REPEAT,
        [LinearFilter]: gl.LINEAR,
        [NearestFilter]: gl.NEAREST,
        [LinearMipmapLinearFilter]: gl.LINEAR_MIPMAP_LINEAR,
        [LinearMipmapNearestFilter]: gl.LINEAR_MIPMAP_NEAREST,
        [NearestMipmapLinearFilter]: gl.NEAREST_MIPMAP_LINEAR,
        [NearestMipmapNearestFilter]: gl.NEAREST_MIPMAP_NEAREST,
      };
      gl.samplerParameteri(sampler, gl.TEXTURE_WRAP_S, parameters[texture.wrapS]!);
      gl.samplerParameteri(sampler, gl.TEXTURE_WRAP_T, parameters[texture.wrapT]!);
      gl.samplerParameteri(sampler, gl.TEXTURE_MIN_FILTER, parameters[texture.minFilter]!);
      gl.samplerParameteri(sampler, gl.TEXTURE_MAG_FILTER, parameters[texture.magFilter]!);
      detachSamplers ??= installSamplers(current);
      // Only Three's state adapter sees this identity. GL always receives storage.
      texture.sourceTexture = binding;
      samplers.set(binding, binding);
      return () => {
        samplers.delete(binding);
        gl.deleteSampler(sampler);
        if (!samplers.size) {
          detachSamplers?.();
          detachSamplers = undefined;
        }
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
      uniforms.source.value = source;
      uniforms.decode.value = true;
      uniforms.dataMap.value = role === "data";
      uniforms.associate.value = role === "premultiplied";
      quad.render(renderer());
    },
    encode(source, options) {
      uniforms.source.value = source;
      uniforms.decode.value = false;
      uniforms.filmic.value = options.filmic;
      uniforms.linearOut.value = Boolean(options.linearOutput);
      uniforms.toneMappingExposure.value = options.exposure;
      quad.render(renderer());
    },
    dispose() {
      restoreQueries();
      canvas.removeEventListener("webglcontextlost", lost);
      canvas.removeEventListener("webglcontextrestored", restored);
      quad.dispose();
      material.dispose();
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
): DeviceProgram {
  const size = new Vector2();
  const tint = new Vector4(1, 1, 1, 1);
  const uniforms: Record<string, IUniform> = {
    tkBaseTint: { value: tint },
    tkUvTransform: { value: new Vector4(1, 1, 0, 0) },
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
uniform vec4 tkBaseTint,tkUvTransform;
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
  #endif
  tkUv = uv*tkUvTransform.xy+tkUvTransform.zw;
  localPosition = transformed;
  tkNormal = normalMatrix * objectNormal;
  vec4 p = modelViewMatrix * vec4(transformed, 1.0);
  tkView = p.xyz;
  gl_Position = projectionMatrix * p;
}`,
          fragmentShader:
            shader.fragment +
            `
uniform float tkCutoff;
uniform bool tkOpaque;
void main() {
  vec4 sampleColor = tkSurface() * tkTint;
  if (sampleColor.a < tkCutoff) discard;
  if (tkOpaque) {
    sampleColor.a = 1.0;
  } else {
    #ifdef PREMULTIPLIED_ALPHA
      sampleColor.rgb *= sampleColor.a;
    #else
      sampleColor.rgb *= tkTint.a;
    #endif
  }
  gl_FragColor = sampleColor;
}`,
        });
  if (material instanceof MeshStandardMaterial) {
    material.customProgramCacheKey = () => shader.sourceHash;
    material.onBeforeCompile = (stage) => {
      Object.assign(stage.uniforms, uniforms);
      stage.vertexShader =
        `uniform vec4 tkBaseTint,tkUvTransform;
        varying vec2 tkUv; varying vec4 tkTint;
        varying vec3 localPosition,tkNormal,tkView;
      ` +
        stage.vertexShader.replace(
          "#include <project_vertex>",
          `#include <project_vertex>
        tkUv=uv*tkUvTransform.xy+tkUvTransform.zw;
        tkTint=tkBaseTint; localPosition=transformed;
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
        vec3 tkViewDx=dFdx(tkView),tkViewDy=dFdy(tkView);
        vec2 tkDu=dFdx(tkUv),tkDv=dFdy(tkUv);
        vec3 tkT=cross(tkViewDy,normal)*tkDu.x+cross(normal,tkViewDx)*tkDv.x;
        vec3 tkB=cross(tkViewDy,normal)*tkDu.y+cross(normal,tkViewDx)*tkDv.y;
        float tkLen=max(dot(tkT,tkT),dot(tkB,tkB));
        if(tkLen>1e-12){
          float tkInv=inversesqrt(tkLen);
          normal=normalize(mat3(tkT*tkInv,tkB*tkInv,normal)*tkN);
        }`
        : "";
      stage.fragmentShader =
        shader.fragment +
        "\nuniform float tkEmissionScale;\n" +
        stage.fragmentShader
          .replace(
            "#include <color_fragment>",
            `#include <color_fragment>
          vec4 tkBase=tkSurface();
          #if !defined(PREMULTIPLIED_ALPHA) && !defined(OPAQUE)
            // Lighting operates on unassociated albedo, including metallic highlights.
            tkBase.rgb=tkBase.a>0.0?tkBase.rgb/tkBase.a:vec3(0.0);
          #endif
          diffuseColor*=vec4(max(tkBase.rgb,vec3(0.0)),clamp(tkBase.a,0.0,1.0))*tkTint;`,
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
    };
  }
  return {
    shader,
    material,
    tint,
    update(values, map, sampling) {
      uniforms.tkUvTransform!.value.set(
        sampling?.uvScaleX ?? 1,
        sampling?.uvScaleY ?? 1,
        sampling?.uvOffsetX ?? 0,
        sampling?.uvOffsetY ?? 0,
      );
      if (material instanceof MeshStandardMaterial)
        uniforms.tkEmissionScale!.value = material.emissiveIntensity;
      uniforms.tkCutoff!.value = material.alphaTest;
      uniforms.tkOpaque!.value = !material.transparent;
      uniforms.uTime!.value = values.time;
      uniforms.tkMap!.value = map;
      for (const name of names) uniforms[name]!.value = values.uniforms[name];
    },
    bind(camera, width, height, capture) {
      size.set(width, height);
      uniforms.tkInverseProjection!.value = camera.projectionMatrixInverse;
      uniforms.tkColor!.value = capture?.texture;
      uniforms.tkDepth!.value = capture?.depthTexture;
    },
  };
}
