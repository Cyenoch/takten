import { ExternalSource, Texture, type WebGPURenderer as PixiRenderer } from "pixi.js";
import {
  ACESFilmicToneMapping,
  AlwaysDepth,
  BackSide,
  Matrix3,
  Matrix4,
  Vector2,
  Vector3,
  Vector4,
  ExternalTexture,
  type FramebufferTexture,
  HalfFloatType,
  LinearSRGBColorSpace,
  LinearMipmapLinearFilter,
  LinearToneMapping,
  type Light,
  Mesh,
  NoBlending,
  NoToneMapping,
  OrthographicCamera,
  PlaneGeometry,
  RenderTarget,
  Scene,
  SRGBColorSpace,
} from "three";
import {
  type Node,
  NodeMaterial,
  MeshBasicNodeMaterial,
  MeshStandardNodeMaterial,
  PMREMGenerator,
  QuadMesh,
  WebGPUBackend,
  WebGPURenderer,
  type CubeRenderTarget,
} from "three/webgpu";
import { BlendMode } from "@takten/render";
import type { ViewInputs } from "./viewMaterials";
import { weatherAlbedoGPU } from "./weatherGPU";
import { installLandscapeGPU } from "./landscapeGPU";
import { destinationInputs, separateAdditiveProgram } from "./blend";
import {
  surfaceSettings,
  surfaceUV,
  surfaceWgsl,
  usesShadowProgram,
  type DeviceProgram,
} from "./programs";
import { edgeShadowGPU } from "./edgeShadow";
import { outlineGPU } from "./outlinesGPU";
import { createShadowPreview } from "./shadowPreviewGPU";
import {
  cameraProjectionMatrixInverse,
  cameraViewMatrix,
  cameraWorldMatrix,
  context,
  getViewPosition,
  isDepthInFront,
  highpModelNormalViewMatrix,
  highpModelViewMatrix,
  positionWorld,
  bool,
  Fn,
  Discard,
  output,
  attribute,
  diffuseColor,
  materialEmissive,
  materialNormal,
  materialOpacity,
  mat3,
  modelNormalMatrix,
  normalLocal,
  normalViewGeometry,
  normalMap,
  reference,
  float,
  positionLocal,
  positionView,
  positionViewDirection,
  screenUV,
  screenCoordinate,
  screenSize,
  sampler,
  uniform,
  uniformTexture,
  wgslFn,
  colorSpaceToWorking,
  renderOutput,
  texture,
  textureLoad,
  premultiplyAlpha,
  unpremultiplyAlpha,
  uv,
  vertexColor,
  vertexIndex,
  vec4,
  vec3,
  vec2,
} from "three/tsl";
import type { RendererOptions } from "../device";
import { gpuCaps } from "../gpuCaps";
import { fallbackDepthTexture, prepareSpatialCamera, spatialDepthTexture } from "./depth";
import type { ParticleCompute } from "../compute/runtime";
import { captureBeforeTransparency, spatialDevice, type SpatialDevice } from "./device";
import { installParticleGPU } from "./particleGPU";
import { ViewLighting } from "./localLightsGPU";
import { installIndoorGPU } from "./indoorGPU";
import { installProbesGPU } from "./probeGPU";
import { installBakedShadowGPU } from "./bakedShadowGPU";
import { surfaceGPU, installVisibilityGPU } from "./visibilityGPU";
import { reflectionsGPU } from "./reflectionsGPU";
import { opticsGPU } from "./opticsGPU";
import {
  coverageThreshold,
  setupDirectionalShadow,
  setupLocalShadow,
  ShadowCulling,
} from "./cascadesGPU";
import { createAtmosphereGPU, panoramaUV } from "./atmosphereGPU";

declare const ENGINE_SPATIAL_SSR: boolean | undefined;

export async function openSpatialGPU(
  pixi: PixiRenderer,
  platform: RendererOptions["platform"],
  device: GPUDevice,
  antialias: boolean,
  compute?: boolean,
): Promise<SpatialDevice> {
  const canvas = platform.createCanvas(4, 4);
  const renderer = new WebGPURenderer({ canvas, device, alpha: true, reversedDepthBuffer: true });
  renderer.lighting = new ViewLighting();
  renderer.drawingPipeline = new ShadowCulling();
  renderer.frameAutoUpdate = false;
  // PixiRender observes device.lost even when the device was explicitly destroyed.
  renderer.onDeviceLost = () => {};
  const onError = device.onuncapturederror;
  try {
    await renderer.init();
    if (!(renderer.backend instanceof WebGPUBackend))
      throw new Error("[render-pixi] Three failed to initialize native WebGPU");
    const particles = compute
      ? new (await import("../compute/runtime")).ParticleCompute(device, renderer)
      : undefined;
    const volumes = compute
      ? new (await import("../fields/volume")).FluidVolumes(device)
      : undefined;
    return createDevice(pixi, device, renderer, antialias, platform.name, particles, volumes);
  } catch (error) {
    await renderer.dispose();
    throw error;
  } finally {
    // r188 assigns the supplied device's handler. Keep the engine's single reporting path.
    device.onuncapturederror = onError;
  }
}

function createDevice(
  pixi: PixiRenderer,
  device: GPUDevice,
  renderer: WebGPURenderer,
  antialias: boolean,
  platform: RendererOptions["platform"]["name"],
  particleCompute?: ParticleCompute,
  volumes?: import("../fields/volume").FluidVolumes,
) {
  const input = texture(undefined, uv().flipY());
  const straight = unpremultiplyAlpha(input);
  const linear = texture();
  function pass(fragmentNode: NodeMaterial["fragmentNode"]) {
    const material = new NodeMaterial();
    material.fragmentNode = fragmentNode;
    material.depthTest = material.depthWrite = false;
    material.blending = NoBlending;
    return material;
  }
  const data = pass(straight);
  const decoded = colorSpaceToWorking(straight, SRGBColorSpace);
  const color = pass(decoded);
  const associated = pass(premultiplyAlpha(decoded));
  // r188 renderOutput unassociates before tone mapping and reassociates in the output space.
  const linearExposure = uniform(1);
  function outputPasses(input: Node<"vec4">, overlay?: ReturnType<typeof outlineGPU>) {
    const apply = (mapped: Node<"vec4">) => (overlay ? overlay.apply(mapped) : mapped);
    const filmic = apply(renderOutput(input, ACESFilmicToneMapping, LinearSRGBColorSpace, false));
    const encoded = (tone: typeof LinearToneMapping | typeof ACESFilmicToneMapping) => {
      if (!overlay) return renderOutput(input, tone, SRGBColorSpace, false);
      const mapped =
        tone === LinearToneMapping
          ? overlay.apply(renderOutput(input, tone, LinearSRGBColorSpace, false))
          : filmic;
      return renderOutput(mapped, NoToneMapping, SRGBColorSpace, false);
    };
    const exposed = input.a
      .lessThanEqual(0)
      .select(vec4(0), vec4(input.rgb.max(0).mul(linearExposure), input.a.clamp(0, 1)));
    return {
      neutral: pass(encoded(LinearToneMapping)),
      filmic: pass(encoded(ACESFilmicToneMapping)),
      linearNeutral: pass(apply(exposed)),
      linearFilmic: pass(filmic),
    };
  }
  const plain = outputPasses(linear);
  function edgePasses(target: RenderTarget, overlay?: ReturnType<typeof outlineGPU>) {
    const edges = uniformTexture(target.textures[1]!);
    const depth = uniformTexture(target.depthTexture!);
    const shadow = wgslFn<Record<string, Node>>(edgeShadowGPU);
    const factor = Fn((builder) => {
      builder.addSamplerNode(edges);
      return shadow({
        pixel: screenCoordinate,
        edges,
        edgeSampler: edges,
        depth,
        reversed: bool(renderer.reversedDepthBuffer),
      }) as Node<"float">;
    })();
    const passes = outputPasses(vec4(linear.rgb.mul(factor), linear.a), overlay);
    return { passes, edges, depth };
  }
  let shadows: ReturnType<typeof edgePasses> | undefined;
  let selectedShadows: ReturnType<typeof edgePasses> | undefined;
  let selected: ReturnType<typeof outputPasses> | undefined;
  let overlay: ReturnType<typeof outlineGPU> | undefined;
  const quad = new QuadMesh(plain.neutral);
  // Automatic MSAA resolves cover color only. textureLoad uses sample zero
  // for multisampled depth, preserving an actual surface at silhouettes.
  const msDepth = textureLoad(undefined, screenCoordinate);
  const resolvedColor = textureLoad(undefined, screenCoordinate);
  function resolve(writeColor: boolean) {
    const material = new NodeMaterial();
    material.blending = NoBlending;
    material.colorWrite = writeColor;
    material.depthFunc = AlwaysDepth;
    material.depthNode = msDepth.r;
    material.fragmentNode = writeColor ? resolvedColor : vec4(0);
    return material;
  }
  const resolveDepth = resolve(false);
  const resolveBoth = resolve(true);
  const emptyLights: Light[] = [];
  return spatialDevice<RenderTarget, CubeRenderTarget>({
    particleCompute,
    volumes,
    available: true,
    renderer,
    pixi,
    Target: RenderTarget,
    createSurface: () => surfaceGPU(renderer),
    createProgram: createSurfaceGPU,
    setupDirectionalShadow,
    setupLocalShadow,
    createShadowPreview,
    retireLighting(scene) {
      renderer.lighting.getNode(scene).setLights(emptyLights);
    },
    copyLightLayout(displayed, staging) {
      (renderer.lighting as ViewLighting).copyLayout(displayed, staging);
    },
    createAtmosphere: createAtmosphereGPU,
    viewMaterial(source, inputs) {
      const { cut, decals, mode, instances, particle } = inputs;
      const material = renderer.library.fromMaterial(source.clone());
      separateAdditiveProgram(material);
      if (particle) installParticleGPU(material, particle);
      const coverage = instances ? attribute("tkCoverage", "vec2") : undefined;
      if (coverage) {
        material.opacityNode = coverage.x;
        material.alphaTestNode = coverageThreshold(coverage.y);
      } else if (material.alphaTest > 0 && !material.alphaToCoverage) {
        material.alphaTestNode ??= coverageThreshold();
        if (material.vertexColors && "map" in material && material.map && !material.opacityNode) {
          // Preserve the f32 rounding after texture × vertex alpha. r188
          // evaluates this node after applying vertex and morph colors.
          material.opacityNode = Fn(() => {
            diffuseColor.a.assign(diffuseColor.a.max(0));
            return materialOpacity;
          })();
        }
      }
      if (
        inputs.maskShadow &&
        (material instanceof MeshStandardNodeMaterial || material instanceof MeshBasicNodeMaterial)
      ) {
        // r188's depth override inherits alphaTest and the image. Supply the
        // source opacity, vertex alpha and per-instance cutoff explicitly.
        const cutoff = coverage?.y ?? reference("alphaTest", "float", material);
        let alpha = material.map ? texture(material.map).a : float(1);
        if (material.vertexColors) alpha = alpha.mul(vertexColor().a);
        const opacity = coverage?.x ?? reference("opacity", "float", material);
        // Round sampled alpha × COLOR_0 before opacity, as in the visible pass.
        if (material.vertexColors && material.map) alpha = alpha.max(0);
        material.maskShadowNode = alpha.mul(opacity).greaterThanEqual(cutoff);
      }
      if (cut) {
        const clip = uniform(cut.projection).mul(vec4(positionWorld, 1));
        const circle = uniform(cut.circle),
          raster = uniform(cut.raster),
          edge = uniform(cut.edge);
        const ndc = clip.xyz.div(clip.w);
        const distance = ndc.xy.sub(circle.xy).mul(raster.xy).length().div(circle.w);
        const pixel = ndc.xy.add(1).mul(raster.zw).floor();
        const threshold = edge.z
          .greaterThan(0.5)
          .select(float(0.5), pixel.dot(vec2(0.06711, 0.00584)).fract().mul(52.982).fract());
        const removed = edge.y.mul(
          distance.smoothstep(edge.x.max(0.000001).oneMinus(), 1).oneMinus(),
        );
        const keep = clip.w
          .lessThanEqual(0)
          .or(isDepthInFront(ndc.z, circle.z).not())
          .or(distance.greaterThanEqual(1))
          .or(removed.lessThanEqual(threshold));
        const shadowMask = material.maskShadowNode as Node<"bool"> | null;
        material.maskNode = keep;
        const coverageMask = cut.edge.w ? keep : bool(true);
        material.maskShadowNode = shadowMask ? coverageMask.and(shadowMask) : coverageMask;
        if (material.fragmentNode) {
          const fragment = material.fragmentNode;
          material.fragmentNode = Fn(() => {
            Discard(keep.not());
            return fragment;
          })();
        }
      }
      if (inputs.foliage || inputs.detail) installLandscapeGPU(material, inputs);
      if (decals || inputs.weather) {
        let color: Node<"vec3"> = diffuseColor.rgb;
        if (inputs.weather && material instanceof MeshStandardNodeMaterial)
          color = weatherAlbedoGPU(material, inputs.weather);
        if (decals) color = decalAlbedoGPU(material, decals, color);
        // r188 evaluates opacity immediately after maps and vertex/instance tint
        // populate diffuseColor. Apply both coatings here, preserving coverage.
        const opacity = material.opacityNode ?? materialOpacity;
        material.opacityNode = Fn(() => {
          diffuseColor.rgb.assign(color);
          return opacity;
        })();
      }
      if (inputs.lighting) installVisibilityGPU(material, inputs);
      if (inputs.probes && material instanceof MeshStandardNodeMaterial)
        installProbesGPU(material, inputs.probes);
      if (inputs.indoor && material instanceof MeshStandardNodeMaterial)
        installIndoorGPU(material, inputs.indoor);
      if (inputs.baked && material instanceof MeshStandardNodeMaterial)
        installBakedShadowGPU(material, inputs.baked);
      if (mode !== undefined) {
        const dst = texture(undefined, screenUV);
        destinationInputs.set(material, (image) => {
          dst.value = image;
        });
        const src = (material.fragmentNode ?? material.outputNode ?? output) as Node<"vec4">;
        const S =
          material.fragmentNode && material.premultipliedAlpha
            ? vec4(src.rgb.mul(src.a), src.a)
            : src;
        const rgb =
          mode === BlendMode.Multiply
            ? S.rgb.mul(dst.rgb).add(S.rgb.mul(dst.a.oneMinus())).add(dst.rgb.mul(S.a.oneMinus()))
            : dst.rgb.sub(S.rgb).max(0);
        const composite = vec4(rgb, S.a.add(dst.a.mul(S.a.oneMinus())));
        if (material.fragmentNode) {
          material.fragmentNode = composite;
          material.premultipliedAlpha = false;
        } else material.outputNode = composite;
      }
      return material;
    },
    createOptics: () => opticsGPU(renderer),
    createFilter: () => new PMREMGenerator(renderer),
    createSkyShader(direction) {
      const material = new NodeMaterial();
      const corner = vec3(
        vertexIndex.equal(1).select(3, -1),
        vertexIndex.equal(2).select(3, -1),
        1,
      );
      const ray = uniform(direction).mul(corner).toVarying();
      const panorama = texture();
      const intensity = uniform(1);
      const mip = uniform(0);
      material.vertexNode = vec4(corner.xy, 0, 1);
      material.fragmentNode = vec4(
        panorama.sample(panoramaUV(ray)).level(mip).rgb.mul(intensity),
        1,
      );
      return {
        material,
        bind(map, scale, level) {
          panorama.value = map;
          intensity.value = scale;
          mip.value = level;
        },
      };
    },
    caps: () => ({ ...gpuCaps(pixi, platform), limits: device.limits }),
    samples: antialias ? 4 : 0,
    beginFrame: (seconds) => renderer.updateFrame(seconds),
    enter() {},
    leave: () => renderer.setRenderTarget(null),
    bind: (target) => renderer.setRenderTarget(target),
    ...((typeof ENGINE_SPATIAL_SSR === "undefined" || ENGINE_SPATIAL_SSR) && {
      createReflections: () => reflectionsGPU(renderer),
    }),
    createSnapshot(source, color, depth, mipmaps) {
      const { width, height } = source;
      const target = new RenderTarget(width, height, {
        type: source.texture.type,
        count: color ? 1 : 0,
        ...(mipmaps && { generateMipmaps: true, minFilter: LinearMipmapLinearFilter }),
        depthBuffer: depth,
        depthTexture: depth
          ? spatialDepthTexture(width, height, renderer.reversedDepthBuffer)
          : null,
      });
      if (!mipmaps && (!depth || !source.samples)) {
        // r188 copies in the current command encoder and resumes with loadOp=load.
        // The types only name FramebufferTexture. The backend also takes render
        // textures, including DepthTexture as used by ViewportDepthTextureNode.
        const copy = (image: RenderTarget["texture"]) =>
          renderer.copyFramebufferToTexture(image as FramebufferTexture);
        return captureBeforeTransparency(renderer, source, target, color, () => {
          if (color) copy(target.texture);
          if (target.depthTexture) copy(target.depthTexture);
        });
      }
      return {
        target,
        color,
        // The opaque render and the reflection composite each resolve color.
        // A multisampled depth input requires a separate shader resolve.
        resolves: source.samples ? 1 + Number(mipmaps) + Number(depth) : 0,
        render(scene, camera, composite) {
          const { autoClear, opaque, transparent } = renderer;
          try {
            renderer.transparent = false;
            renderer.render(scene, camera);
            if (!composite?.reuse) {
              if (depth && source.samples) {
                msDepth.value = source.depthTexture!;
                if (color) resolvedColor.value = source.texture;
                quad.material = color ? resolveBoth : resolveDepth;
                renderer.setRenderTarget(target);
                quad.render(renderer);
              } else {
                // r188 generates the destination mip chain after this native copy.
                renderer.copyTextureToTexture(source.texture, target.texture);
                if (depth)
                  renderer.copyTextureToTexture(source.depthTexture!, target.depthTexture!);
              }
            }
          } finally {
            renderer.setRenderTarget(source);
            renderer.transparent = transparent;
          }
          composite?.draw();
          // Load the same multisampled attachments. r188 refreshes shadows
          // once per camera within our explicit renderer.updateFrame().
          try {
            renderer.autoClear = false;
            renderer.opaque = false;
            renderer.render(scene, camera);
            return true;
          } finally {
            renderer.autoClear = autoClear;
            renderer.opaque = opaque;
          }
        },
      };
    },
    publish(target) {
      const { width, height } = target;
      const format = target.texture.type === HalfFloatType ? "rgba16float" : "rgba8unorm";
      const resource = device.createTexture({
        label: "Takten spatial color",
        size: { width, height },
        format,
        usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING,
      });
      const destination = new ExternalTexture(resource);
      destination.generateMipmaps = false;
      const texture = new Texture({
        source: new ExternalSource({ resource, renderer: pixi, width, height }),
      });
      return {
        texture,
        update: () => renderer.copyTextureToTexture(target.texture, destination),
        dispose() {
          texture.destroy(true);
          destination.dispose();
          resource.destroy();
        },
      };
    },
    borrow: (source) => pixi.texture.getGpuSource(source.source),
    bindSampler(texture, owner) {
      // r188 WebGPUBackend owns the texture and caches independent GPUSamplers.
      const backend = renderer.backend as unknown as {
        get(source: typeof owner): { texture: GPUTexture };
      };
      texture.sourceTexture = backend.get(owner).texture;
      return { dispose() {} };
    },
    decode(source, role) {
      input.value = source;
      quad.material = role === "data" ? data : role === "premultiplied" ? associated : color;
      quad.render(renderer);
    },
    encode(source, options, edges, selection) {
      linear.value = source;
      renderer.toneMappingExposure = options.exposure;
      linearExposure.value = options.exposure;
      if (selection) {
        overlay ??= outlineGPU(selection, renderer.reversedDepthBuffer);
        overlay.bind(selection);
      }
      let passes = plain;
      if (edges) {
        const active = selection
          ? (selectedShadows ??= edgePasses(edges, overlay))
          : (shadows ??= edgePasses(edges));
        active.edges.value = edges.textures[1]!;
        active.depth.value = edges.depthTexture!;
        passes = active.passes;
      } else if (selection) passes = selected ??= outputPasses(linear, overlay);
      quad.material = options.linearOutput
        ? options.filmic
          ? passes.linearFilmic
          : passes.linearNeutral
        : options.filmic
          ? passes.filmic
          : passes.neutral;
      quad.render(renderer);
    },
    async dispose() {
      for (const material of [
        color,
        associated,
        data,
        ...Object.values(plain),
        ...Object.values(shadows?.passes ?? {}),
        ...Object.values(selectedShadows?.passes ?? {}),
        ...Object.values(selected ?? {}),
        resolveDepth,
        resolveBoth,
      ])
        material.dispose();
      await renderer.dispose();
    },
  });
}

/** Exercise the actual mesh, resolve and texture copy before requesting a presentation context. */
export function probeMesh(spatial: SpatialDevice): Texture {
  const scene = new Scene();
  const geometry = new PlaneGeometry(2, 2);
  const material = new MeshBasicNodeMaterial({ color: 0x3366cc });
  // Draw the probe in camera space. This builds Three's lazy camera-world uniform
  // before scene lights so their shared WGSL field order is stable on reload.
  material.positionNode = cameraWorldMatrix.mul(vec4(positionLocal.xy, -1, 1)).xyz;
  scene.add(new Mesh(geometry, material));
  const camera = new OrthographicCamera(-1, 1, 1, -1, 0.1, 10);
  prepareSpatialCamera(camera, spatial.renderer);
  camera.position.z = 1;
  try {
    return spatial.draw(scene, camera, spatial, 4, 4, {
      clearColor: 0,
      clearAlpha: 0,
      exposure: 1,
      filmic: false,
    });
  } finally {
    material.dispose();
    geometry.dispose();
  }
}

// A depth draw projects geometry through the light. Managed coverage still
// belongs to the receiving camera, including for offscreen casters.
function shadowViewInputs(horizon: Node<"vec2"> | undefined, normal: boolean) {
  const view = uniform(new Matrix4());
  const projection = uniform(new Matrix4());
  const size = uniform(new Vector2());
  const ortho = uniform(false);
  // Match highpModelViewMatrix for the display camera. A model slot can
  // share one program across meshes with different world transforms.
  const modelView = uniform(new Matrix4()).onObjectUpdate(({ object }, self) =>
    self.value.multiplyMatrices(view.value, object!.matrixWorld),
  );
  const point = modelView.mul(positionLocal).xyz.toVarying();
  const clip = projection.mul(vec4(point, 1));
  const w = clip.w.abs().lessThan(1e-7).select(float(1), clip.w);
  const normalMatrix = mat3(view).mul(modelNormalMatrix);
  return {
    inputs: {
      normalMatrix,
      viewNormal: normal
        ? normalMatrix.mul(normalLocal).normalize().toVarying().normalize()
        : vec3(0, 0, 1),
      viewDirection: ortho.select(vec3(0, 0, 1), point.negate().normalize()),
      screenUv: clip.xy.div(w).mul(vec2(0.5, -0.5)).add(0.5),
      uSize: size,
      ...(horizon && {
        horizonVisibility: point.z
          .negate()
          .sub(horizon.x)
          .mul(horizon.y)
          .smoothstep(0, 1)
          .oneMinus(),
      }),
    },
    bind(camera, width, height) {
      view.value.copy(camera.matrixWorldInverse);
      projection.value.copy(camera.projectionMatrix);
      size.value.set(width, height);
      ortho.value = camera instanceof OrthographicCamera;
    },
  } satisfies { inputs: Record<string, Node>; bind: NonNullable<DeviceProgram["bindShadow"]> };
}

export function createSurfaceGPU(
  shader: DeviceProgram["shader"],
  vertexColors = false,
  uvChannel = 0,
): DeviceProgram {
  const code = surfaceWgsl(shader);
  const material = shader.lighting === "pbr" ? new MeshStandardNodeMaterial() : new NodeMaterial();
  if (shader.lighting !== "pbr") Object.assign(material, surfaceSettings);
  material.name = shader.sourceFile;
  const time = uniform(0);
  const transform = uniform(new Matrix3());
  const inputs: Record<string, Node> = {
    tkUv: shader.spatial.uv ? transform.mul(vec3(uv(uvChannel), 1)).xy : vec2(0),
    localPosition: positionLocal,
    normalMatrix: highpModelNormalViewMatrix,
    viewNormal: shader.spatial.normal ? normalViewGeometry : vec3(0, 0, 1),
    viewDirection: positionViewDirection,
    screenUv: screenUV,
    uSize: screenSize,
    uTime: time,
  };
  const color = shader.spatial.color ? texture() : undefined;
  const horizon = shader.spatial.horizon ? uniform(new Vector2()) : undefined;
  const shadowView =
    shader.spatial.viewDependent !== false
      ? shadowViewInputs(horizon, shader.spatial.normal)
      : undefined;
  if (shadowView) material.contextNode = context({ modelViewMatrix: highpModelViewMatrix });
  if (horizon) {
    const distance = positionView.z.negate().sub(horizon.x).mul(horizon.y);
    inputs.horizonVisibility = distance.smoothstep(0, 1).oneMinus();
  }
  const map = shader.spatial.map ? texture() : undefined;
  // These slots may point at the same texture on first draw and diverge on a later commit.
  const detail = shader.spatial.detail ? uniformTexture() : undefined;
  const layers = shader.spatial.layers ? uniformTexture() : undefined;
  const depth = shader.spatial.depth
    ? texture(fallbackDepthTexture(material), screenUV)
    : undefined;
  if (color) inputs.tkColor = inputs.tkColorSampler = color;
  if (map) inputs.tkMap = inputs.tkMapSampler = map;
  if (detail) inputs.tkDetail = inputs.tkDetailSampler = detail;
  if (layers) inputs.tkLayers = inputs.tkLayersSampler = layers;
  if (depth) {
    const solid = getViewPosition(screenUV, depth, cameraProjectionMatrixInverse);
    inputs.depthGap = positionView.z.sub(solid.z).max(0);
    if (shader.spatial.depthSamples) {
      const z = cameraProjectionMatrixInverse.mul(vec4(0, 0, 1, 0));
      const w = cameraProjectionMatrixInverse.mul(vec4(0, 0, 0, 1));
      inputs.tkSceneDepth = depth;
      inputs.tkDepthFit = vec4(z.z.negate(), w.z.negate(), z.w, w.w);
      inputs.tkEyeDepth = positionView.z.negate();
    }
  }
  const params = Object.entries(shader.uniforms).map(([name, type]) => {
    const node =
      type === "float"
        ? uniform(0)
        : type === "vec2"
          ? uniform(new Vector2())
          : type === "vec3"
            ? uniform(new Vector3())
            : uniform(new Vector4());
    inputs[name] = node;
    return { name, node };
  });
  const tint = uniform(new Vector4(1, 1, 1, 1));
  const modulation = vertexColors ? tint.mul(vertexColor()) : tint;
  if (shader.spatial.tint) inputs.surfaceTint = modulation.rgb;
  // The managed effect signature guarantees vec4<f32>. Three's native function type erases it.
  const entry = wgslFn<Record<string, Node>>(code);
  const channels = shader.channels ?? [];
  const sample = (index: number) =>
    Fn((builder) => {
      // A native WGSL function takes explicit samplers even when Three would use textureLoad.
      for (const input of [color, map, detail, layers]) if (input) builder.addSamplerNode(input);
      const bindings = { ...inputs };
      if (shadowView && builder.material && "isShadowPassMaterial" in builder.material)
        Object.assign(bindings, shadowView.inputs);
      if (shader.spatial.normal && shader.lighting === "pbr" && material.side === BackSide)
        bindings.viewNormal = (bindings.viewNormal as Node<"vec3">).negate();
      if (channels.length) bindings.tkChannel = float(index);
      return entry(bindings) as Node<"vec4">;
    })();
  const result = sample(0);
  const emissionScale = uniform(1);
  const cutoff = uniform(0);
  const threshold = coverageThreshold(cutoff);
  const straight = uniform(0);
  const opaque = uniform(false);
  const opacity = result.a.clamp().mul(modulation.a);
  let shadowMask: Node = opacity.greaterThanEqual(cutoff);
  if (material instanceof MeshStandardNodeMaterial) {
    const associated = straight.equal(0).and(opaque.not());
    const albedo = associated.select(unpremultiplyAlpha(result), result);
    material.colorNode = vec4(albedo.rgb.max(0), result.a.clamp()).mul(modulation);
    // Three handles straight input in setupOutput. A pre-associated entry was unassociated for lighting.
    material.outputNode = associated.select(premultiplyAlpha(output), output);
    for (const [index, name] of channels.entries()) {
      const value = sample(index + 1);
      if (shader.spatial.discards !== false) shadowMask = shadowMask.bypass(value);
      if (name === "emission")
        material.emissiveNode = materialEmissive.add(value.rgb.max(0).mul(emissionScale));
      if (name === "materialFactors") {
        material.roughnessNode = value.x.clamp();
        material.metalnessNode = value.y.clamp();
      }
      if (name === "tangentNormal")
        material.normalNode = normalMap(value.xyz.normalize().mul(0.5).add(0.5));
    }
  } else {
    // Unlit fragments own their final color. Three's fog would add RGB even at zero coverage.
    material.fog = false;
    material.fragmentNode = Fn(() => {
      Discard(opacity.lessThan(cutoff));
      return vec4(
        result.rgb
          .mul(shader.spatial.tint ? vec3(1) : modulation.rgb)
          .mul(opaque.or(straight.greaterThan(0)).select(float(1), modulation.a)),
        opaque.select(float(1), opacity),
      );
    })();
  }
  return {
    shader,
    vertexColors,
    material,
    tint: tint.value,
    horizon: horizon?.value,
    bindShadow: shadowView?.bind,
    update(values, image, detailImage, layerImage, sampling, imported) {
      surfaceUV(transform.value, sampling, imported);
      if (material instanceof MeshStandardNodeMaterial)
        emissionScale.value = material.emissiveIntensity;
      cutoff.value = material.alphaTest;
      material.alphaTestNode = material.alphaTest > 0 ? threshold : null;
      // r188 already evaluates a masked PBR colorNode. Explicit discard and
      // unlit fragment programs also need coverage on the depth override.
      const unlitMask = shader.lighting === "unlit" && material.alphaTest > 0;
      material.maskShadowNode = usesShadowProgram(shader.spatial, unlitMask) ? shadowMask : null;
      straight.value = Number(material.premultipliedAlpha);
      opaque.value = !material.transparent;
      time.value = values.time;
      if (map && image) map.value = image;
      if (detail && detailImage) detail.value = detailImage;
      if (layers && layerImage) layers.value = layerImage;
      for (const { name, node } of params) {
        const value = values.uniforms[name]!;
        if (typeof value === "number") node.value = value;
        else if (typeof node.value !== "number") node.value.fromArray(value);
      }
    },
    bind(_camera, _width, _height, capture) {
      if (color) color.value = capture!.texture;
      if (depth) depth.value = capture!.depthTexture!;
    },
  };
}

// A native WGSL call needs a sampler even for nearest-filtered textures.
function decalSampler(image: ReturnType<typeof uniformTexture>) {
  return Fn((builder) => {
    builder.addSamplerNode(image);
    return sampler(image);
  })();
}

function decalAlbedoGPU(
  material: NodeMaterial,
  decals: NonNullable<ViewInputs["decals"]>,
  base: Node<"vec3">,
) {
  const paint = wgslFn<Record<string, Node>>(projectPaint);
  const perturb = wgslFn<Record<string, Node>>(projectNormal);
  // r188 deduplicates render updates by the previous texture. Object updates keep
  // independent slots current when they start with the same image and then diverge.
  const table = uniformTexture(decals.table).onObjectUpdate(() => decals.table);
  for (const [index, run] of decals.runs.entries()) {
    const image = uniformTexture(run.color).onObjectUpdate(() => decals.runs[index]!.color);
    const limits = uniform(new Vector2()).onRenderUpdate((_, node) => {
      const { start, count } = decals.runs[index]!;
      return node.value.set(start, start + count);
    });
    const inputs = {
      world: positionWorld,
      rows: table,
      paint: image,
      paintSampler: decalSampler(image),
      limits,
    };
    base = paint({ base, ...inputs }) as Node<"vec3">;
    if (run.normal) {
      const normal = uniformTexture(run.normal).onObjectUpdate(() => decals.runs[index]!.normal);
      material.normalNode = perturb({
        ...inputs,
        baseNormal: material.normalNode ?? materialNormal,
        view: cameraViewMatrix,
        normalMap: normal,
        normalSampler: decalSampler(normal),
      }) as Node<"vec3">;
    }
  }
  return base;
}

// Three evaluates color and surface normals separately. Both channels use the same
// box, facing, gradient and alpha tests, including the receiver's cutout coverage.
const projectionInputs =
  "world:vec3f,rows:texture_2d<f32>,paint:texture_2d<f32>,paintSampler:sampler,limits:vec2f";
const projectRows = `
  let dx=dpdx(world); let dy=dpdy(world);
  // WebGPU raster Y points down. Match the visible triangle used by WebGL.
  let face=normalize(cross(dy,dx));
  for(var i=i32(limits.x);i<i32(limits.y);i++) {
    let box=mat4x4f(textureLoad(rows,vec2i(0,i),0),textureLoad(rows,vec2i(1,i),0),textureLoad(rows,vec2i(2,i),0),textureLoad(rows,vec2i(3,i),0));
    let p=(box*vec4f(world,1.0)).xyz;
    let axis=textureLoad(rows,vec2i(4,i),0);
    let tint=textureLoad(rows,vec2i(5,i),0);
    let params=textureLoad(rows,vec2i(6,i),0);
    if(abs(p.x)>0.5 || abs(p.y)>0.5 || p.z>params.z || p.z< -1.0-params.z || dot(axis.xyz,face)<axis.w){continue;}
    let du=(box*vec4f(dx,0.0)).xy;
    let dv=(box*vec4f(dy,0.0)).xy;
    let c=textureSampleGrad(paint,paintSampler,p.xy+0.5,du,dv)*tint;
    if(c.a<params.x){continue;}`;

const projectPaint = `fn projectPaint(base:vec3f,${projectionInputs})->vec3f {
  var D=base;
  ${projectRows}
    let S=c.rgb*c.a;
    switch i32(params.y) {
      case 0:{D=S+D*(1.0-c.a);} case 1:{D=S+D;} case 2:{D=S*D+D*(1.0-c.a);}
      case 3:{D=S+D-S*D;} case 4:{D=D*(1.0-c.a);} default:{D=max(D-S,vec3f(0.0));}
    }
  }
  return D;
}`;

const projectNormal = `fn projectNormal(baseNormal:vec3f,view:mat4x4f,normalMap:texture_2d<f32>,normalSampler:sampler,${projectionInputs})->vec3f {
  var N=baseNormal;
  ${projectRows}
    let t=textureLoad(rows,vec2i(7,i),0).xyz;
    let n=textureSampleGrad(normalMap,normalSampler,p.xy+0.5,du,dv).xyz*2.0-1.0;
    let projected=mat3x3f(t,cross(axis.xyz,t),axis.xyz)*n;
    N=normalize(mix(N,(view*vec4f(projected,0.0)).xyz,c.a));
  }
  return N;
}`;
