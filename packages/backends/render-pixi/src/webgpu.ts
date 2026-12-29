/** Only `loadWebGPU` imports these modules when a game turns WebGPU on. */
import { FXAA_WGSL, SMAA_EDGES_WGSL, SMAA_WEIGHTS_WGSL, SMAA_BLEND_WGSL } from "@takten/render/aa";

declare const ENGINE_SPATIAL_AA: boolean | undefined;
export const aa =
  typeof ENGINE_SPATIAL_AA === "undefined" || ENGINE_SPATIAL_AA
    ? { FXAA_WGSL, SMAA_EDGES_WGSL, SMAA_WEIGHTS_WGSL, SMAA_BLEND_WGSL }
    : undefined;

export { batchWgsl } from "./batcher.wgsl";
export { debugWgsl } from "./debug.wgsl";
export { openWebGPU } from "./gpuDevice";
export { GpuFrameCounter } from "./gpuStats";
export { canvasGroupWgsl } from "./groupFade.wgsl";
export { COMPOSITE_WGSL, COPY_WGSL, lightWgsl, surfaceWgsl } from "./lightShaders.wgsl";
export { meshWgsl } from "./meshNode.wgsl";
export { msdfWgsl } from "./msdf.wgsl";
export { passWgsl } from "./pass.wgsl";
export { BLOOM_DOWN_WGSL, BLOOM_PREFILTER_WGSL, BLOOM_UP_WGSL } from "@takten/render/optics";
export { PIXEL_PICTURE_WGSL, stageWgsl } from "./postShaders.wgsl";
export { shadedWgsl } from "./shadedShader.wgsl";
export { tileWgsl } from "./tilemap.wgsl";
export {
  UI_BLUR_DOWN_WGSL,
  UI_BLUR_UP_WGSL,
  uiBlurCompositeWgsl,
  uiBlurPassWgsl,
} from "./uiBackdropBlur.wgsl";
export { uiSdfWgsl } from "./uiSdfShader.wgsl";
export { uiTextWgsl } from "./uiTextShader.wgsl";
export { uiClipMeshWgsl } from "./uiClipMesh.wgsl";
