import { ExternalSource, Texture, type WebGPURenderer as PixiRenderer } from "pixi.js";
import {
  ACESFilmicToneMapping,
  DepthTexture,
  Vector2,
  Vector3,
  Vector4,
  ExternalTexture,
  LinearToneMapping,
  Mesh,
  MeshBasicMaterial,
  NoBlending,
  OrthographicCamera,
  PlaneGeometry,
  RenderTarget,
  Scene,
  SRGBColorSpace,
} from "three";
import {
  type Node,
  NodeMaterial,
  PMREMGenerator,
  QuadMesh,
  WebGPUBackend,
  WebGPURenderer,
  type CubeRenderTarget,
} from "three/webgpu";
import { surfaceSettings, type SurfaceProgram } from "./programs";
import {
  cameraProjectionMatrixInverse,
  getViewPosition,
  highpModelNormalViewMatrix,
  normalViewGeometry,
  positionLocal,
  positionView,
  positionViewDirection,
  screenUV,
  screenSize,
  uniform,
  wgslFn,
  colorSpaceToWorking,
  renderOutput,
  texture,
  unpremultiplyAlpha,
  uv,
  vertexColor,
  vec4,
  vec3,
  vec2,
} from "three/tsl";
import type { RendererOptions } from "../device";
import { gpuCaps } from "../gpuCaps";
import type { ParticleCompute } from "../compute/runtime";
import { spatialDevice, type SpatialDevice } from "./device";

export async function openSpatialGPU(
  pixi: PixiRenderer,
  platform: RendererOptions["platform"],
  device: GPUDevice,
  antialias: boolean,
  compute?: boolean,
): Promise<SpatialDevice> {
  const canvas = platform.createCanvas(4, 4);
  const renderer = new WebGPURenderer({ canvas, device, alpha: true });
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
  const color = pass(colorSpaceToWorking(straight, SRGBColorSpace));
  // r188 renderOutput unassociates before tone mapping and reassociates in the output space.
  const neutral = pass(renderOutput(linear, LinearToneMapping, SRGBColorSpace, false));
  const filmic = pass(renderOutput(linear, ACESFilmicToneMapping, SRGBColorSpace, false));
  const quad = new QuadMesh(neutral);
  return spatialDevice<RenderTarget, CubeRenderTarget>({
    particleCompute,
    volumes,
    available: true,
    renderer,
    pixi,
    Target: RenderTarget,
    createProgram: createSurfaceGPU,
    createFilter: () => new PMREMGenerator(renderer),
    caps: () => gpuCaps(pixi, platform),
    samples: antialias ? 4 : 0,
    beginFrame: (seconds) => renderer.updateFrame(seconds),
    enter() {},
    leave: () => renderer.setRenderTarget(null),
    bind: (target) => renderer.setRenderTarget(target),
    publish(target) {
      const { width, height } = target;
      const resource = device.createTexture({
        label: "Takten spatial color",
        size: { width, height },
        format: "rgba8unorm",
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
      return () => {};
    },
    decode(source, isData) {
      input.value = source;
      quad.material = isData ? data : color;
      quad.render(renderer);
    },
    encode(source, options) {
      linear.value = source;
      renderer.toneMappingExposure = options.exposure;
      quad.material = options.filmic ? filmic : neutral;
      quad.render(renderer);
    },
    async dispose() {
      for (const material of [color, data, neutral, filmic]) material.dispose();
      await renderer.dispose();
    },
  });
}

/** Exercise the actual mesh, resolve and texture copy before requesting a presentation context. */
export function probeMesh(spatial: SpatialDevice): Texture {
  const scene = new Scene();
  const geometry = new PlaneGeometry(2, 2);
  const material = new MeshBasicMaterial({ color: 0x3366cc });
  scene.add(new Mesh(geometry, material));
  const camera = new OrthographicCamera(-1, 1, 1, -1, 0.1, 10);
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

function createSurfaceGPU(shader: SurfaceProgram["shader"], vertexColors = false): SurfaceProgram {
  if (!shader.wgsl)
    throw new Error(`[render-pixi] WebGPU ${shader.sourceFile}: missing prepared WGSL surface`);
  const material = new NodeMaterial();
  Object.assign(material, surfaceSettings);
  material.name = shader.sourceFile;
  const time = uniform(0);
  const inputs: Record<string, Node> = {
    tkUv: shader.spatial.uv ? uv() : vec2(0),
    localPosition: positionLocal,
    normalMatrix: highpModelNormalViewMatrix,
    viewNormal: shader.spatial.normal ? normalViewGeometry : vec3(0, 0, 1),
    viewDirection: positionViewDirection,
    screenUv: screenUV,
    uSize: screenSize,
    uTime: time,
  };
  const color = shader.spatial.color ? texture() : undefined;
  const map = shader.spatial.map ? texture() : undefined;
  const depth = shader.spatial.depth ? texture(new DepthTexture(1, 1), screenUV) : undefined;
  if (color) inputs.tkColor = inputs.tkColorSampler = color;
  if (map) inputs.tkMap = inputs.tkMapSampler = map;
  if (depth) {
    const solid = getViewPosition(screenUV, depth, cameraProjectionMatrixInverse);
    inputs.depthGap = positionView.z.sub(solid.z).max(0);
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
  // The managed effect signature guarantees vec4<f32>. Three's native function type erases it.
  const result = wgslFn<Record<string, Node>>(shader.wgsl)(inputs) as Node<"vec4">;
  material.fragmentNode = result.mul(vec4(modulation.rgb, 1)).mul(modulation.a);
  return {
    shader,
    material,
    tint: tint.value,
    update(values, image) {
      time.value = values.time;
      if (map && image) map.value = image;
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
