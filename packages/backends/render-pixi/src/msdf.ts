import {
  BufferImageSource,
  CanvasSource,
  CompressedSource,
  ImageSource,
  Shader,
  Texture,
  UniformGroup,
} from "pixi.js";

import { programs, setTexture, textureResources } from "./programs";

export type DistanceFieldKind = "sdf" | "msdf" | "mtsdf";

export const MSDF_MODE_VALUE: Record<DistanceFieldKind, 0 | 1 | 2> = {
  sdf: 0,
  msdf: 1,
  mtsdf: 2,
};

export const MSDF_EVAL_GLSL = `float median(float r, float g, float b) {
  return max(min(r, g), min(max(r, g), b));
}

vec4 evalMsdf(
  vec4 texel,
  float mode,
  float screenPxRange,
  float outlineNorm,
  float outlineOnly,
  vec4 fillColor,
  vec4 outlinePremul
) {
  float sd;
  float sdOuter;
  if (mode < 0.5) {
    sd = texel.r * texel.a - 0.5;
    sdOuter = sd;
  } else if (mode < 1.5) {
    sd = median(texel.r, texel.g, texel.b) - 0.5;
    sdOuter = sd;
  } else {
    sd = median(texel.r, texel.g, texel.b) - 0.5;
    sdOuter = texel.a - 0.5;
  }

  float maxSafeOutline = max(0.0, 0.5 - 0.5 / screenPxRange);
  float effOutline = min(outlineNorm, maxSafeOutline);
  if (outlineOnly > 0.5) {
    float cov = clamp((sdOuter + effOutline) * screenPxRange + 0.5, 0.0, 1.0);
    return fillColor * cov;
  }

  float fillCov = clamp(sd * screenPxRange + 0.5, 0.0, 1.0);
  if (effOutline > 0.0) {
    float outerCov = clamp((sdOuter + effOutline) * screenPxRange + 0.5, 0.0, 1.0);
    return mix(outlinePremul, fillColor, fillCov) * outerCov;
  }
  return fillColor * fillCov;
}`;

export const MSDF_GL_VERTEX = `#version 300 es
in vec2 aPosition;
in vec2 aUV;
uniform mat3 uProjectionMatrix;
uniform mat3 uWorldTransformMatrix;
uniform mat3 uTransformMatrix;
uniform vec4 uWorldColorAlpha;
uniform vec4 uColor;
out vec2 vUv;
out vec4 vColor;
void main() {
  vUv = aUV;
  vColor = uColor * uWorldColorAlpha;
  vec2 p = (uProjectionMatrix * uWorldTransformMatrix * uTransformMatrix * vec3(aPosition, 1.0)).xy;
  gl_Position = vec4(p, 0.0, 1.0);
}`;

export const MSDF_GL_FRAGMENT = `#version 300 es
precision highp float;
in vec2 vUv;
in vec4 vColor;
uniform sampler2D uTexture;
layout(std140) uniform msdfValues {
  vec4 uFieldParams;   // pxRange, texWidth, texHeight, mode (0=sdf, 1=msdf, 2=mtsdf)
  vec4 uOutlineParams; // outlineNorm, outlineOnly, 0, 0
  vec4 uOutlineColor;  // premultiplied RGBA
};
out vec4 finalColor;

${MSDF_EVAL_GLSL}

void main() {
  vec2 texSize = max(uFieldParams.yz, vec2(1.0));
  vec2 dx = dFdx(vUv) * texSize;
  vec2 dy = dFdy(vUv) * texSize;
  float texelsPerPx = sqrt(0.5 * (dot(dx, dx) + dot(dy, dy)));
  float screenPxRange = max(uFieldParams.x / max(texelsPerPx, 1e-6), 1.0);

  vec4 texel = texture(uTexture, vUv);
  finalColor = evalMsdf(
    texel,
    uFieldParams.w,
    screenPxRange,
    uOutlineParams.x,
    uOutlineParams.y,
    vColor,
    uOutlineColor * vColor.a
  );
}`;

export interface MsdfShaderOptions {
  readonly texture?: Texture;
  readonly mode?: DistanceFieldKind;
  readonly pxRange?: number;
  /** Outline expansion in normalized `[0..1]` field units (`outlineTexels / pxRange`). */
  readonly outlineNorm?: number;
  /** True to render only the expanded outer silhouette using `vColor` (for separated outline/shadow passes). */
  readonly outlineOnly?: boolean;
  /** 0xRRGGBB outline colour for single-pass fill+outline rendering. */
  readonly outlineColor?: number;
  readonly outlineAlpha?: number;
}

/**
 * Ensures an MSDF/MTSDF/SDF texture uses `alphaMode: "no-premultiply-alpha"` without mutating a
 * shared premultiplied sprite atlas or copying through a premultiplying 2D canvas.
 */
export function ensureNonPremultipliedTexture(
  texture: Texture,
  filter?: "linear" | "nearest",
): Texture {
  const { source } = texture;
  const scaleMode = filter ?? source.scaleMode;
  if (source.alphaMode === "no-premultiply-alpha" && source.scaleMode === scaleMode) {
    return texture;
  }
  const frame = texture.frame.clone();
  if (source instanceof ImageSource && source.resource) {
    return new Texture({
      source: new ImageSource({
        resource: source.resource,
        resolution: source.resolution,
        scaleMode,
        alphaMode: "no-premultiply-alpha",
      }),
      frame,
    });
  }
  if (source instanceof BufferImageSource) {
    return new Texture({
      source: new BufferImageSource({
        resource: source.resource,
        width: source.pixelWidth,
        height: source.pixelHeight,
        resolution: source.resolution,
        format: source.format,
        scaleMode,
        alphaMode: "no-premultiply-alpha",
      }),
      frame,
    });
  }
  if (source instanceof CanvasSource && source.resource) {
    return new Texture({
      source: new CanvasSource({
        resource: source.resource,
        width: source.width,
        height: source.height,
        resolution: source.resolution,
        scaleMode,
        alphaMode: "no-premultiply-alpha",
      }),
      frame,
    });
  }
  if (source instanceof CompressedSource && source.resource) {
    return new Texture({
      source: new CompressedSource({
        resource: source.resource,
        width: source.pixelWidth,
        height: source.pixelHeight,
        format: source.format,
        resolution: source.resolution,
        scaleMode,
        alphaMode: "no-premultiply-alpha",
      }),
      frame,
    });
  }
  const gpuData = (source as { readonly _gpuData?: Record<string, unknown> })._gpuData;
  if (!gpuData || Object.keys(gpuData).length === 0) {
    source.alphaMode = "no-premultiply-alpha";
    source.scaleMode = scaleMode;
    return texture;
  }
  throw new Error(
    `[render-pixi] MSDF/MTSDF texture "${texture.label || "unnamed"}" was already uploaded with alphaMode "${source.alphaMode}"`,
  );
}

function assertNonPremultiplied(texture: Texture): void {
  if (texture === Texture.EMPTY) return;
  if (texture.source.alphaMode !== "no-premultiply-alpha") {
    throw new Error(
      `[render-pixi] MSDF/MTSDF shader requires texture alphaMode "no-premultiply-alpha", got "${texture.source.alphaMode}"`,
    );
  }
}

/** Creates a dual-backend (`GlProgram` + `GpuProgram`) MSDF/MTSDF/SDF shader backed by a static `std140` UBO. */
export function createMsdfShader(options: MsdfShaderOptions = {}): Shader {
  const texture = options.texture ?? Texture.EMPTY;
  assertNonPremultiplied(texture);
  const group = new UniformGroup(
    {
      uFieldParams: { value: new Float32Array(4), type: "vec4<f32>" as const },
      uOutlineParams: { value: new Float32Array(4), type: "vec4<f32>" as const },
      uOutlineColor: { value: new Float32Array(4), type: "vec4<f32>" as const },
    },
    { ubo: true, isStatic: true },
  );
  const shader = new Shader({
    ...programs("msdf", { vertex: MSDF_GL_VERTEX, fragment: MSDF_GL_FRAGMENT }, (code) =>
      code.msdfWgsl(),
    ),
    resources: {
      msdfValues: group,
      ...textureResources("uTexture", texture.source),
    },
  });
  updateMsdfShader(shader, options);
  return shader;
}

/** Updates an `MsdfShader` in place, marking its static UBO dirty only when parameters actually change. */
export function updateMsdfShader(shader: Shader, options: MsdfShaderOptions): void {
  const texture = options.texture ?? Texture.EMPTY;
  assertNonPremultiplied(texture);
  if (shader.resources.uTexture !== texture.source) {
    setTexture(shader, "uTexture", texture.source);
  }
  const group = shader.resources.msdfValues as UniformGroup;
  const fieldParams = group.uniforms.uFieldParams as Float32Array;
  const outlineParams = group.uniforms.uOutlineParams as Float32Array;
  const outlineColor = group.uniforms.uOutlineColor as Float32Array;

  const pxRange = options.pxRange ?? 4;
  const texW = texture.source.pixelWidth || 1;
  const texH = texture.source.pixelHeight || 1;
  const mode = MSDF_MODE_VALUE[options.mode ?? "msdf"];
  const outlineNorm = options.outlineNorm ?? 0;
  const outlineOnly = options.outlineOnly ? 1 : 0;
  const rgb = options.outlineColor ?? 0x000000;
  const oa = options.outlineAlpha ?? 1;
  const or = Math.fround((((rgb >> 16) & 0xff) / 255) * oa);
  const og = Math.fround((((rgb >> 8) & 0xff) / 255) * oa);
  const ob = Math.fround(((rgb & 0xff) / 255) * oa);
  const oAlpha = Math.fround(oa);

  const dirty =
    fieldParams[0] !== Math.fround(pxRange) ||
    fieldParams[1] !== texW ||
    fieldParams[2] !== texH ||
    fieldParams[3] !== mode ||
    outlineParams[0] !== Math.fround(outlineNorm) ||
    outlineParams[1] !== outlineOnly ||
    outlineColor[0] !== or ||
    outlineColor[1] !== og ||
    outlineColor[2] !== ob ||
    outlineColor[3] !== oAlpha;

  if (!dirty) return;
  fieldParams[0] = pxRange;
  fieldParams[1] = texW;
  fieldParams[2] = texH;
  fieldParams[3] = mode;
  outlineParams[0] = outlineNorm;
  outlineParams[1] = outlineOnly;
  outlineColor[0] = or;
  outlineColor[1] = og;
  outlineColor[2] = ob;
  outlineColor[3] = oAlpha;
  group.update();
}
