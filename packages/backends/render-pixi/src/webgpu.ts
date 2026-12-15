/** What only WebGPU needs. Nothing else may import these files: `loadWebGPU` does when a game turns WebGPU on. */
export { batchWgsl } from "./batcher.wgsl";
export { debugWgsl } from "./debug.wgsl";
export { openWebGPU } from "./gpuDevice";
export { GpuFrameCounter } from "./gpuStats";
export { canvasGroupWgsl } from "./groupFade.wgsl";
export { COMPOSITE_WGSL, COPY_WGSL, lightWgsl, surfaceWgsl } from "./lightShaders.wgsl";
export { meshWgsl } from "./meshNode.wgsl";
export { msdfWgsl } from "./msdf.wgsl";
export { passWgsl } from "./pass.wgsl";
export {
  BLOOM_DOWN_WGSL,
  BLOOM_PREFILTER_WGSL,
  BLOOM_UP_WGSL,
  PIXEL_PICTURE_WGSL,
  stageWgsl,
} from "./postShaders.wgsl";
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
