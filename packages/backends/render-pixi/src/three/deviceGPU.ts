import { installWeightedGPU, splitGPU } from "./transparencyGPU";
import { OpaquePyramid } from "./pyramid";
import { opaqueFilterGPU } from "./pyramidGPU";
import { installTransmissionGPU } from "./transmissionGPU";
import { planeGPU } from "./waterGPU";
import { ripplesGPU } from "./ripplesGPU";
import { ExternalSource, Texture, type WebGPURenderer as PixiRenderer } from "pixi.js";
import { FluidVolumes } from "../fields/volumeView";
import { volumeGPU } from "../fields/volume";
import {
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
  FloatType,
  LinearSRGBColorSpace,
  LinearMipmapLinearFilter,
  LinearToneMapping,
  type ToneMapping,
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
  MeshPhysicalNodeMaterial,
  MeshStandardNodeMaterial,
  PMREMGenerator,
  QuadMesh,
  RectAreaLightNode,
  type CubeRenderTarget,
} from "three/webgpu";
import { BlendMode } from "@takten/render";
import { filteredMaterial } from "./shadingGPU";
import { deblockShader } from "./deblock";
import type { ViewInputs } from "./viewMaterials";
import { weatherAlbedoGPU } from "./weatherGPU";
import { skinningNode } from "./crowdGPU";
import { installLandscapeGPU } from "./landscapeGPU";
import { installDetailGPU } from "./surfaceDetailGPU";
import { remapsPaint } from "./detailShader";
import { destinationInputs, framebufferSnapshot, separateAdditiveProgram } from "./blend";
import {
  surfaceSettings,
  surfaceUV,
  surfaceWgsl,
  usesShadowProgram,
  type DeviceProgram,
} from "./programs";
import { edgeShadowGPU } from "./edgeShadow";
import { ApertureGPU } from "./apertureGPU";
import { inkGPU } from "./inkGPU";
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
  materialColor,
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
  texture3D,
  premultiplyAlpha,
  unpremultiplyAlpha,
  uv,
  vertexColor,
  vertexIndex,
  vec4,
  vec3,
  vec2,
} from "three/tsl";
import { lut3D } from "three/addons/tsl/display/Lut3DNode.js";
import type { RendererOptions } from "../device";
import { gpuCaps } from "../gpuCaps";
import { fallbackDepthTexture, prepareSpatialCamera, spatialDepthTexture } from "./depth";
import type { ParticleCompute } from "../compute/runtime";
import { spatialDevice, toneMappings, type SpatialDevice } from "./device";
import { installParticleGPU, SmokeMaterial } from "./particleGPU";
import { SpatialRendererGPU } from "./rendererGPU";
import { installIndoorGPU } from "./indoorGPU";
import { installProbesGPU } from "./probeGPU";
import { installBakedShadowGPU } from "./bakedShadowGPU";
import { geometryGPU, surfaceGPU, installVisibilityGPU } from "./visibilityGPU";
import { reflectionsGPU } from "./reflectionsGPU";
import { depthReducerGPU } from "./hizGPU";
import { occlusionGPU } from "./occlusionGPU";
import { indirectGPU } from "./indirectGPU";
import { installScatteringGPU, scatterFilterGPU } from "./scatteringGPU";
import { ScatteringPass } from "./scattering";
import { opticsGPU } from "./opticsGPU";
import { DEBAND_WGSL } from "@takten/render/optics";
import {
  coverageThreshold,
  setupDirectionalShadow,
  createShadowBlit,
  setupLocalShadow,
  ShadowCulling,
} from "./cascadesGPU";
import { createAtmosphereGPU, panoramaUV } from "./atmosphereGPU";
import { environmentPassGPU } from "./environmentPassGPU";

declare const ENGINE_SPATIAL_SSR: boolean | undefined;
declare const ENGINE_SPATIAL_SSIL: boolean | undefined;
declare const ENGINE_RENDER_DEBUG: boolean | undefined;

export async function openSpatialGPU(
  pixi: PixiRenderer,
  platform: RendererOptions["platform"],
  device: GPUDevice,
  antialias: boolean,
  compute?: boolean,
): Promise<SpatialDevice> {
  const canvas = platform.createCanvas(4, 4);
  const renderer = new SpatialRendererGPU({ canvas, device, reversedDepthBuffer: true });
  renderer.drawingPipeline = new ShadowCulling();
  renderer.frameAutoUpdate = false;
  // PixiRender observes device.lost even when the device was explicitly destroyed.
  renderer.onDeviceLost = () => {};
  const onError = device.onuncapturederror;
  try {
    await renderer.init();
    const particles = compute
      ? new (await import("../compute/runtime")).ParticleCompute(device, renderer)
      : undefined;
    const computeGrid = compute ? (await import("../fields/volumeCompute")).computeGrid : undefined;
    const volumes = new FluidVolumes(volumeGPU, computeGrid?.bind(undefined, device));
    return createDevice(pixi, device, renderer, antialias, platform.name, volumes, particles);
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
  renderer: SpatialRendererGPU,
  antialias: boolean,
  platform: RendererOptions["platform"]["name"],
  volumes: FluidVolumes,
  particleCompute?: ParticleCompute,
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
  const deband = uniform(1 / 255);
  const applyDeband = wgslFn<Record<string, Node>>(DEBAND_WGSL);
  const dither = (encoded: Node<"vec4">) =>
    applyDeband({ c: encoded, p: screenCoordinate, amount: deband }) as Node<"vec4">;
  function outputPass(
    input: Node<"vec4">,
    tone: ToneMapping,
    linearOutput: boolean,
    overlay?: ReturnType<typeof outlineGPU>,
    grading?: ReturnType<typeof colorGrading>,
  ) {
    if (!linearOutput && !overlay && !grading)
      return pass(dither(renderOutput(input, tone, SRGBColorSpace, false)));
    // Three's LinearToneMapping clamps to one. Keep highlights for display-linear stages.
    let mapped: Node<"vec4"> =
      linearOutput && tone === LinearToneMapping
        ? input.a
            .lessThanEqual(0)
            .select(vec4(0), vec4(input.rgb.max(0).mul(linearExposure), input.a.clamp(0, 1)))
        : renderOutput(input, tone, LinearSRGBColorSpace, false);
    if (grading) mapped = grading.apply(mapped);
    if (overlay) mapped = overlay.apply(mapped);
    return pass(
      linearOutput ? mapped : dither(renderOutput(mapped, NoToneMapping, SRGBColorSpace, false)),
    );
  }
  function colorGrading(initial: import("three").Data3DTexture) {
    const cube = texture3D(initial);
    const strength = uniform(1);
    const nodes: ReturnType<typeof lut3D>[] = [];
    return {
      apply(mapped: Node<"vec4">) {
        const graded = lut3D(unpremultiplyAlpha(mapped), cube, initial.width, strength);
        nodes.push(graded);
        // r188 declares the addon's output as an untyped Node. Lut3DNode.setup returns vec4.
        return premultiplyAlpha(graded as unknown as Node<"vec4">);
      },
      bind(texture: import("three").Data3DTexture, intensity: number) {
        cube.value = texture;
        strength.value = intensity;
        for (const node of nodes) node.size.value = texture.width;
      },
    };
  }
  function edgeInput(target: RenderTarget) {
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
    return { input: vec4(linear.rgb.mul(factor), linear.a), edges, depth };
  }
  const variants = new Map<
    number,
    { material: NodeMaterial; edge?: ReturnType<typeof edgeInput>; ink?: ReturnType<typeof inkGPU> }
  >();
  let grading: ReturnType<typeof colorGrading> | undefined;
  let overlay: ReturnType<typeof outlineGPU> | undefined;
  const quad = new QuadMesh(data);
  const split = splitGPU(renderer);
  let culling: ReturnType<typeof occlusionGPU> | undefined;
  let apertures: ApertureGPU | undefined;
  let reducer: ReturnType<typeof opaqueFilterGPU> | undefined;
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
  const shadowBlit = createShadowBlit(renderer.reversedDepthBuffer);
  const emptyLights: Light[] = [];
  return spatialDevice<RenderTarget, CubeRenderTarget>({
    particleCompute,
    volumes,
    available: true,
    renderer,
    pixi,
    crowd: {
      maxTextureSize: device.limits.maxTextureDimension2D,
      maxAttributes: device.limits.maxVertexAttributes,
      maxBuffers: device.limits.maxVertexBuffers,
      type: FloatType,
      writeRows(image, data, start, count) {
        // r188 WebGPUTextureUtils copies the full image for DataTexture updates.
        // The initial Three upload owns the texture and its lifetime.
        const backend = renderer.backend as unknown as {
          get(source: typeof image): { texture: GPUTexture };
        };
        const bytesPerRow = image.width * 4 * data.BYTES_PER_ELEMENT;
        device.queue.writeTexture(
          { texture: backend.get(image).texture, origin: { y: start } },
          data,
          { offset: start * bytesPerRow, bytesPerRow },
          { width: image.width, height: count },
        );
      },
    },
    Target: RenderTarget,
    createSurface: () => surfaceGPU(renderer),
    createPlane: planeGPU,
    createRipples: () => ripplesGPU(renderer),
    createScattering: () => new ScatteringPass(scatterFilterGPU(renderer)),
    bindApertures: () => (apertures ??= new ApertureGPU()).bind(renderer),
    createProgram: createSurfaceGPU,
    setLTC: RectAreaLightNode.setLTC,
    setupDirectionalShadow,
    setupLocalShadow,
    shadowBlit,
    createShadowPreview,
    retireLighting(scene) {
      renderer.lighting.getNode(scene).setLights(emptyLights);
    },
    copyLightLayout(displayed, staging) {
      renderer.lighting.copyLayout(displayed, staging);
    },
    createAtmosphere: createAtmosphereGPU,
    viewMaterial(source, inputs) {
      const { cut, decals, mode, instances, particle } = inputs;
      const base = renderer.library.fromMaterial(source.clone());
      const material =
        particle?.smoke && inputs.particleSun && base instanceof MeshStandardNodeMaterial
          ? new SmokeMaterial(inputs.particleSun, particle.smoke).copy(base)
          : inputs.shading && base instanceof MeshStandardNodeMaterial
            ? filteredMaterial(base, inputs.shading, inputs.reflections, inputs.toon)
            : base;
      separateAdditiveProgram(material);
      if (material instanceof MeshPhysicalNodeMaterial && material.transmission > 0)
        installTransmissionGPU(material);
      const baseMap = !particle?.flipbook && !remapsPaint(inputs.finish);
      if (baseMap && inputs.deblock) {
        const { map, grid, inspection } = inputs.deblock;
        const image = uniformTexture(map);
        const filter = wgslFn<Record<string, Node>>(deblockShader("wgsl", map));
        const p = uniform(map.matrix).mul(vec3(uv(map.channel), 1)).xy;
        const sampled = filter({
          tex: image,
          samp: decalSampler(image),
          p,
          dx: p.dFdx(),
          dy: p.dFdy(),
          grid: uniform(grid),
          inspect: uniform(inspection),
          pixel: screenCoordinate.x,
        }) as Node<"vec4">;
        material.colorNode = sampled.mul(vec4(reference("color", "color", material), 1));
      }
      if (baseMap && source.userData.tkAssociateMap)
        material.colorNode = premultiplyAlpha(
          (material.colorNode ?? materialColor) as Node<"vec4">,
        );
      if (
        inputs.finish &&
        (material instanceof MeshStandardNodeMaterial || material instanceof MeshBasicNodeMaterial)
      )
        installDetailGPU(material, inputs.finish, inputs.deblock);
      if (inputs.palette) material.positionNode = skinningNode(inputs.palette);
      if (particle) installParticleGPU(material, particle, inputs.particleFlow, inputs.deblock);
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
        material.maskShadowNode = material.alphaHash
          ? hashedCoverage(alpha.mul(opacity))
          : alpha.mul(opacity).greaterThanEqual(cutoff);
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
        // Only auxiliary geometry passes need the analytic aperture on a fully
        // foreground mesh. Color uses the hardware comparison against the proxy.
        const visible =
          cut.stencil === "front"
            ? Fn((builder) => (builder.material === material ? bool(true) : keep))()
            : keep;
        material.maskNode = visible;
        const coverageMask = cut.edge.w ? keep : bool(true);
        material.maskShadowNode = shadowMask ? coverageMask.and(shadowMask) : coverageMask;
        if (material.fragmentNode) {
          const fragment = material.fragmentNode;
          material.fragmentNode = Fn(() => {
            Discard(visible.not());
            return fragment;
          })();
        }
      }
      if (inputs.foliage || inputs.detail || inputs.caster) installLandscapeGPU(material, inputs);
      if (inputs.pick) {
        const selection = geometryGPU(renderer, material, false, undefined, inputs.pick);
        material.dispose();
        return selection;
      }
      const exposure =
        inputs.indoor && material instanceof MeshStandardNodeMaterial
          ? installIndoorGPU(material, inputs.indoor)
          : undefined;
      if (decals || inputs.weather) {
        let color: Node<"vec3"> = diffuseColor.rgb;
        if (inputs.weather && material instanceof MeshStandardNodeMaterial)
          color = weatherAlbedoGPU(material, inputs.weather, exposure);
        if (decals) color = decalAlbedoGPU(material, decals, color);
        // r188 evaluates opacity immediately after maps and vertex/instance tint
        // populate diffuseColor. Apply both coatings here, preserving coverage.
        const opacity = material.opacityNode ?? materialOpacity;
        material.opacityNode = Fn(() => {
          const coverage = (opacity as Node<"float">).toVar();
          coverage.toStack();
          diffuseColor.rgb.assign(color);
          return coverage;
        })();
      }
      if (inputs.lighting) installVisibilityGPU(material, inputs);
      if (inputs.scattering) installScatteringGPU(material, inputs.scattering);
      if (inputs.probes && material instanceof MeshStandardNodeMaterial)
        installProbesGPU(material, inputs.probes);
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
      if (inputs.weighted) installWeightedGPU(material);
      return material;
    },
    createOptics: () => opticsGPU(renderer, device),
    createFilter: () => new PMREMGenerator(renderer),
    createEnvironmentPass: () => environmentPassGPU(renderer),
    supportsAerialVolume: () => device.limits.maxTextureDimension3D >= 32,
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
    renderSplit: split.render,
    createDepthReducer: () => depthReducerGPU(renderer),
    createOcclusion: () => (culling ??= occlusionGPU(renderer, device))(),
    ...((typeof ENGINE_SPATIAL_SSR === "undefined" || ENGINE_SPATIAL_SSR) && {
      createReflections: () => reflectionsGPU(renderer),
    }),
    ...((typeof ENGINE_SPATIAL_SSIL === "undefined" ||
      ENGINE_SPATIAL_SSIL ||
      ENGINE_RENDER_DEBUG) && {
      createIndirect: () => indirectGPU(renderer),
    }),
    // r188 ends the pass (resolving its MSAA color), copies in the same encoder,
    // then resumes with loadOp=load on the original color and depth attachments.
    createDestination: (linear) => framebufferSnapshot(renderer, linear),
    createSnapshot(source, color, depth, filter) {
      const { width, height } = source;
      const target = new RenderTarget(width, height, {
        type: source.texture.type,
        count: color ? 1 : 0,
        ...(filter === "hardware" && {
          generateMipmaps: true,
          minFilter: LinearMipmapLinearFilter,
        }),
        depthBuffer: depth,
        stencilBuffer: depth && source.stencilBuffer,
        depthTexture: depth
          ? spatialDepthTexture(width, height, renderer.reversedDepthBuffer, source.stencilBuffer)
          : null,
      });
      const pyramid =
        filter === "filtered" ? new OpaquePyramid(RenderTarget, target.texture) : undefined;
      return {
        target,
        color,
        filter,
        pyramid,
        split: filter !== "none" || (depth && source.samples > 0),
        copy(separate) {
          if (!separate) {
            // r188 also accepts render textures such as ViewportDepthTextureNode's DepthTexture.
            const copy = (image: RenderTarget["texture"]) =>
              renderer.copyFramebufferToTexture(image as FramebufferTexture);
            if (color) copy(target.texture);
            if (target.depthTexture) copy(target.depthTexture);
            return source.samples ? 1 : 0;
          }
          try {
            if (depth && source.samples) {
              msDepth.value = source.depthTexture!;
              if (color) resolvedColor.value = source.texture;
              quad.material = color ? resolveBoth : resolveDepth;
              renderer.setRenderTarget(target);
              quad.render(renderer);
            } else {
              // r188 generates the destination mip chain after this native copy.
              if (color) renderer.copyTextureToTexture(source.texture, target.texture);
              if (depth) renderer.copyTextureToTexture(source.depthTexture!, target.depthTexture!);
            }
            if (pyramid) pyramid.build((reducer ??= opaqueFilterGPU(renderer)));
            return depth && source.samples ? 1 : 0;
          } finally {
            renderer.setRenderTarget(source);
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
    encode(source, options, edges, selection, lines) {
      deband.value = options.deband === false ? 0 : 1 / 255;
      linear.value = source;
      renderer.toneMappingExposure = options.exposure;
      linearExposure.value = options.exposure;
      if (selection) {
        overlay ??= outlineGPU(selection, renderer.reversedDepthBuffer);
        overlay.bind(selection);
      }
      const { grade } = options;
      if (grade) grading ??= colorGrading(grade.texture);
      const tone = toneMappings[options.toneMapping];
      const linearOutput = !!options.linearOutput;
      const key =
        Number(!!edges) +
        2 * Number(!!selection) +
        4 * Number(!!grade) +
        8 * Number(linearOutput) +
        16 * Number(!!lines) +
        32 * tone;
      let variant = variants.get(key);
      if (!variant) {
        const drawOutline = selection ? overlay : undefined;
        const applyGrade = grade ? grading : undefined;
        const edge = edges ? edgeInput(edges) : undefined;
        const ink = lines
          ? inkGPU(lines, edge?.input ?? linear, renderer.reversedDepthBuffer)
          : undefined;
        const material = outputPass(
          ink?.input ?? edge?.input ?? linear,
          tone,
          linearOutput,
          drawOutline,
          applyGrade,
        );
        variant = { material, edge, ink };
        variants.set(key, variant);
      }
      if (grade) grading!.bind(grade.texture, grade.intensity);
      if (lines) variant.ink!.bind(lines);
      const { material, edge } = variant;
      if (edge && edges) {
        edge.edges.value = edges.textures[1]!;
        edge.depth.value = edges.depthTexture!;
      }
      quad.material = material;
      quad.render(renderer);
    },
    async dispose() {
      apertures?.dispose();
      split.dispose();
      reducer?.dispose();
      shadowBlit.dispose();
      for (const material of [
        color,
        associated,
        data,
        ...Array.from(variants.values(), ({ material }) => material),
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
      toneMapping: "linear",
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
  const colorMaxLod = shader.spatial.colorLod ? uniform(0) : undefined;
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
  if (colorMaxLod) inputs.tkColorMaxLod = colorMaxLod;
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
      if (material.alphaHash) Discard(hashedCoverage(opacity).not());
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
      material.maskShadowNode = material.alphaHash
        ? hashedCoverage(opacity)
        : usesShadowProgram(shader.spatial, unlitMask)
          ? shadowMask
          : null;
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
      if (colorMaxLod) colorMaxLod.value = Math.max(0, capture!.texture.mipmaps.length - 1);
      if (depth) depth.value = capture!.depthTexture!;
    },
  };
}

// The shadow override inherits the map but omits alphaHash. Reuse Three's
// object-space discard with the source's full alpha, including instance opacity.
function hashedCoverage(alpha: Node<"float">) {
  const coverage = new MeshBasicNodeMaterial();
  coverage.alphaHash = true;
  coverage.colorNode = vec4(1, 1, 1, alpha);
  coverage.opacityNode = float(1);
  return Fn((builder) => {
    coverage.setupDiffuseColor(builder);
    return bool(true);
  })();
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
