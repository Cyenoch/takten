import { Renderer, StandardNodeLibrary, WebGPUBackend, WGSLNodeBuilder } from "three/webgpu";
import { ViewLighting } from "./localLightsGPU";

// r188 exposes this method on NodeBuilder, but its type declaration omits it.
const Builder = WGSLNodeBuilder as new (
  ...args: ConstructorParameters<typeof WGSLNodeBuilder>
) => WGSLNodeBuilder & { isAvailable(name: string): boolean };

class DeviceBuilder extends Builder {
  override isAvailable(name: string): boolean {
    // Three caches this answer across renderers. The device that owns the sampler
    // also selects the LTC pair, including after a change in adapter features.
    if (name === "float32Filterable") return this.renderer.hasFeature("float32-filterable");
    return super.isAvailable(name);
  }
}

class DeviceBackend extends WebGPUBackend {
  createNodeBuilder(...args: ConstructorParameters<typeof WGSLNodeBuilder>) {
    return new DeviceBuilder(...args);
  }
}

/** Use Three's standard material library and the WebGPU device already opened by Pixi. */
export class SpatialRendererGPU extends Renderer {
  readonly isWebGPURenderer = true;
  override library = new StandardNodeLibrary();
  override lighting = new ViewLighting();

  constructor(options: {
    device: GPUDevice;
    canvas?: HTMLCanvasElement | OffscreenCanvas;
    reversedDepthBuffer: boolean;
  }) {
    super(new DeviceBackend(options), options);
  }
}
