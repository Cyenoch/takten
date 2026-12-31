import {
  type Camera,
  DepthStencilFormat,
  DepthTexture,
  FloatType,
  type Material,
  RenderTarget,
  type OrthographicCamera,
  type PerspectiveCamera,
  UnsignedIntType,
  UnsignedInt248Type,
  type WebGLRenderer,
  WebGLCoordinateSystem,
} from "three";
import type { WebGPURenderer } from "three/webgpu";

type ViewCamera = PerspectiveCamera | OrthographicCamera;
export type SpatialProjection =
  | Pick<WebGPURenderer, "coordinateSystem" | "reversedDepthBuffer">
  | {
      readonly coordinateSystem: WebGLRenderer["coordinateSystem"];
      readonly capabilities: Pick<WebGLRenderer["capabilities"], "reversedDepthBuffer">;
    };

// r188 exposes a getter only. Both Three renderers set this field after our
// culling step, and Camera.copy copies both matrices but omits the flag.
function setDirection(camera: Camera, reversed: boolean) {
  (camera as Camera & { _reversedDepth: boolean })._reversedDepth = reversed;
}

function reversed(source: SpatialProjection | Camera) {
  if ("reversedDepth" in source) return source.reversedDepth;
  return "capabilities" in source
    ? source.capabilities.reversedDepthBuffer
    : source.reversedDepthBuffer;
}

export function minSpatialNdc(source: SpatialProjection | Camera) {
  return source.coordinateSystem === WebGLCoordinateSystem && !reversed(source) ? -1 : 0;
}

export function prepareSpatialCamera(camera: ViewCamera, source: SpatialProjection | Camera) {
  camera.coordinateSystem = source.coordinateSystem;
  setDirection(camera, reversed(source));
  camera.updateProjectionMatrix();
}

export function cloneSpatialCamera(camera: ViewCamera) {
  const clone = camera.clone();
  setDirection(clone, camera.reversedDepth);
  return clone;
}

// A standalone depth texture inherits the current sample count in r188.
// The sampled snapshot stays single-sample even when compiling a 4x view.
export function fallbackDepthTexture(material: Material) {
  const depthTexture = new DepthTexture(1, 1);
  const target = new RenderTarget(1, 1, { count: 0, depthTexture });
  material.addEventListener("dispose", () => target.dispose());
  return depthTexture;
}

export const stencilBits = { cutaway: 0x0f, silhouette: 0x10, subsurface: 0x40 } as const;

export function spatialDepthTexture(
  width: number,
  height: number,
  reversedDepth: boolean,
  stencil = false,
) {
  if (stencil) {
    // Explicit D24S8 avoids requiring the optional WebGPU depth32float-stencil8 feature.
    const texture = new DepthTexture(width, height, UnsignedInt248Type);
    texture.format = DepthStencilFormat;
    return texture;
  }
  return new DepthTexture(width, height, reversedDepth ? FloatType : UnsignedIntType);
}

// A receiver can have a cutaway, decals and soft intersections in one shader.
export const spatialDepthGLSL = `
#ifndef TK_SPATIAL_DEPTH
#define TK_SPATIAL_DEPTH
#ifdef USE_REVERSED_DEPTH_BUFFER
  const float tkDepthClear = 0.0;
  float tkDepthNdc(float raw) { return raw; }
  bool tkDepthInFront(float a, float b) { return a > b; }
#else
  const float tkDepthClear = 1.0;
  float tkDepthNdc(float raw) { return raw * 2.0 - 1.0; }
  bool tkDepthInFront(float a, float b) { return a < b; }
#endif
#endif
`;
