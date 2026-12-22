import { ExternalSource, Texture, type WebGPURenderer as PixiRenderer } from "pixi.js";
import {
  ACESFilmicToneMapping,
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
  NodeMaterial,
  PMREMGenerator,
  QuadMesh,
  WebGPUBackend,
  WebGPURenderer,
  type CubeRenderTarget,
} from "three/webgpu";
import { colorSpaceToWorking, renderOutput, texture, unpremultiplyAlpha, uv } from "three/tsl";
import type { RendererOptions } from "../device";
import { gpuCaps } from "../gpuCaps";
import { spatialDevice, type SpatialDevice } from "./device";

export async function openSpatialGPU(
  pixi: PixiRenderer,
  platform: RendererOptions["platform"],
  device: GPUDevice,
  antialias: boolean,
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
    return createDevice(pixi, device, renderer, antialias, platform.name);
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
    available: true,
    renderer,
    pixi,
    Target: RenderTarget,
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
