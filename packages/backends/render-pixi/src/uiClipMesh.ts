import {
  ExtensionType,
  extensions,
  Matrix,
  Shader,
  Texture,
  UniformGroup,
  type InstructionPipe,
  type InstructionSet,
  type Mesh,
  type Renderer,
  type RenderPipe,
} from "pixi.js";

import { ColorMesh, WRAP_CODE, writeTrimBounds } from "./batchNodes";
import { programs, setTexture, textureResources } from "./programs";
import { resolveUiClip, writeOuterClipFades, type UiClipState } from "./uiSdfPipe";
import { OUTER_FADE_VECTORS, UI_CLIP_GLSL } from "./uiSdfShader";

const wrapCode = (expr: string): string => WRAP_CODE.replace(/\buWrap\b/g, expr);

const UI_CLIP_MESH_VERTEX = `#version 300 es
in vec2 aPosition;
in vec2 aUV;
in vec4 aColor;
uniform mat3 uProjectionMatrix;
uniform mat3 uWorldTransformMatrix;
uniform mat3 uTransformMatrix;
uniform vec4 uWorldColorAlpha;
uniform vec4 uColor;
layout(std140) uniform uiClipMeshValues {
  mat3 uTextureMatrix;
  vec4 uClampFrame;
  vec4 uWrap;
  vec4 uTrimBounds;
  vec4 uFlash;
  vec4 uClipRect;
  vec4 uClipRadii;
  vec4 uClipFade;
  vec4 uClipFadeBounds;
  vec4 uOuterFades[9];
};
out vec2 vUv;
out vec4 vColor;
out vec2 vClipPos;
out vec4 vFadeDist;
flat out vec2 vClipHalf;
out vec2 vGroupPos;
void main() {
  vec4 color = aColor.abgr;
  vUv = aUV;
  vColor = vec4(color.rgb * color.a, color.a) * uColor * uWorldColorAlpha;
  vec2 groupPos = (uTransformMatrix * vec3(aPosition, 1.0)).xy;
  vGroupPos = groupPos;
  vec2 clipHalf = uClipRect.zw * 0.5;
  vClipPos = groupPos - (uClipRect.xy + clipHalf);
  vClipHalf = clipHalf;
  vFadeDist = vec4(
    groupPos.y - uClipFadeBounds.x,
    uClipFadeBounds.y - groupPos.x,
    uClipFadeBounds.z - groupPos.y,
    groupPos.x - uClipFadeBounds.w
  );
  vec2 p = (uProjectionMatrix * uWorldTransformMatrix * vec3(groupPos, 1.0)).xy;
  gl_Position = vec4(p, 0.0, 1.0);
}`;

const UI_CLIP_MESH_FRAGMENT = `#version 300 es
precision highp float;
in vec2 vUv;
in vec4 vColor;
in vec2 vClipPos;
in vec4 vFadeDist;
flat in vec2 vClipHalf;
in vec2 vGroupPos;
uniform sampler2D uTexture;
layout(std140) uniform uiClipMeshValues {
  mat3 uTextureMatrix;
  vec4 uClampFrame;
  vec4 uWrap;
  vec4 uTrimBounds;
  vec4 uFlash;
  vec4 uClipRect;
  vec4 uClipRadii;
  vec4 uClipFade;
  vec4 uClipFadeBounds;
  vec4 uOuterFades[9];
};
out vec4 finalColor;

${UI_CLIP_GLSL}
${wrapCode("uWrap.xy")}

void main() {
  vec2 clipDx = dFdx(vClipPos);
  vec2 clipDy = dFdy(vClipPos);
  float clipPerPx = max(sqrt(0.5 * (dot(clipDx, clipDx) + dot(clipDy, clipDy))), 1e-6);

  vec2 w = wrapped(vUv);
  if (any(lessThan(w, uTrimBounds.xy)) || any(greaterThan(w, uTrimBounds.zw))) {
    finalColor = vec4(0.0);
    return;
  }
  vec2 uv = (uTextureMatrix * vec3(w, 1.0)).xy;
  vec4 texel = texture(uTexture, clamp(uv, uClampFrame.xy, uClampFrame.zw));

  float clipDist = sdRoundedBox(vClipPos, vClipHalf, uClipRadii);
  float clipCov =
    clamp(0.5 - clipDist / clipPerPx, 0.0, 1.0) *
    clipFadeEdgesCov(vFadeDist, uClipFade) *
    outerClipFadesCov(vGroupPos, uOuterFades);
  if (clipCov <= 0.0) {
    finalColor = vec4(0.0);
    return;
  }

  vec4 col = texel * vColor;
  finalColor = vec4(mix(col.rgb, uFlash.rgb * col.a, uFlash.a), col.a) * clipCov;
}`;

const uiClipMeshUniforms = () => ({
  uTextureMatrix: { value: new Matrix(), type: "mat3x3<f32>" as const },
  uClampFrame: { value: new Float32Array(4), type: "vec4<f32>" as const },
  uWrap: { value: new Float32Array(4), type: "vec4<f32>" as const },
  uTrimBounds: { value: new Float32Array(4), type: "vec4<f32>" as const },
  uFlash: { value: new Float32Array(4), type: "vec4<f32>" as const },
  uClipRect: { value: new Float32Array(4), type: "vec4<f32>" as const },
  uClipRadii: { value: new Float32Array(4), type: "vec4<f32>" as const },
  uClipFade: { value: new Float32Array(4), type: "vec4<f32>" as const },
  uClipFadeBounds: { value: new Float32Array(4), type: "vec4<f32>" as const },
  uOuterFades: {
    value: new Float32Array(OUTER_FADE_VECTORS * 4),
    type: "vec4<f32>" as const,
    size: OUTER_FADE_VECTORS,
  },
});

/** Shader applying analytic rounded-clip + multi-layer `edgeFade` coverage to UI image/drawing meshes. */
export class UiClipMeshShader {
  readonly shader: Shader;
  private readonly group: UniformGroup;

  constructor() {
    const structures = uiClipMeshUniforms();
    this.group = new UniformGroup(structures, { ubo: true });
    this.shader = new Shader({
      ...programs(
        "ui-clip-mesh",
        { vertex: UI_CLIP_MESH_VERTEX, fragment: UI_CLIP_MESH_FRAGMENT },
        (code) => code.uiClipMeshWgsl(structures),
      ),
      resources: {
        uiClipMeshValues: this.group,
        ...textureResources("uTexture", Texture.WHITE.source),
      },
    });
  }

  sync(
    texture: Texture,
    flash: number,
    clip: UiClipState,
    wrapX: number,
    wrapY: number,
    tick: number,
  ): void {
    const uniforms = this.group.uniforms as {
      uTextureMatrix: Matrix;
      uClampFrame: Float32Array;
      uWrap: Float32Array;
      uTrimBounds: Float32Array;
      uFlash: Float32Array;
      uClipRect: Float32Array;
      uClipRadii: Float32Array;
      uClipFade: Float32Array;
      uClipFadeBounds: Float32Array;
      uOuterFades: Float32Array;
    };
    setTexture(this.shader, "uTexture", texture.source);
    uniforms.uTextureMatrix = texture.textureMatrix.mapCoord;
    uniforms.uClampFrame.set(texture.textureMatrix.uClampFrame);
    uniforms.uWrap[0] = wrapX;
    uniforms.uWrap[1] = wrapY;
    writeTrimBounds(texture, uniforms.uTrimBounds);
    for (let i = 0; i < 4; i++) uniforms.uFlash[i] = ((flash >>> (8 * i)) & 0xff) / 0xff;
    const c = resolveUiClip(clip, tick);
    uniforms.uClipRect[0] = c.x;
    uniforms.uClipRect[1] = c.y;
    uniforms.uClipRect[2] = c.w;
    uniforms.uClipRect[3] = c.h;
    uniforms.uClipRadii[0] = c.rTL;
    uniforms.uClipRadii[1] = c.rTR;
    uniforms.uClipRadii[2] = c.rBR;
    uniforms.uClipRadii[3] = c.rBL;
    uniforms.uClipFade[0] = c.fadeTop;
    uniforms.uClipFade[1] = c.fadeRight;
    uniforms.uClipFade[2] = c.fadeBottom;
    uniforms.uClipFade[3] = c.fadeLeft;
    uniforms.uClipFadeBounds[0] = c.fadeTopPos;
    uniforms.uClipFadeBounds[1] = c.fadeRightPos;
    uniforms.uClipFadeBounds[2] = c.fadeBottomPos;
    uniforms.uClipFadeBounds[3] = c.fadeLeftPos;
    writeOuterClipFades(c, uniforms.uOuterFades, 0);
  }

  destroy(): void {
    this.shader.destroy();
    this.group.buffer?.destroy();
  }
}

export function clipHasActiveFade(clip: UiClipState | undefined): boolean {
  for (let c: UiClipState | undefined = clip; c; c = c.parent) {
    if (c.fadeTop > 0 || c.fadeRight > 0 || c.fadeBottom > 0 || c.fadeLeft > 0) return true;
  }
  return false;
}

/**
 * Delegates renderable validation/execution to Pixi's built-in `mesh` pipe while syncing
 * `UiClipMeshShader` uniforms at execute time AFTER `updateRenderGroupTransforms` completes.
 */
export class UiClipMeshPipe implements RenderPipe<ColorMesh> {
  static extension = {
    type: [ExtensionType.WebGLPipes, ExtensionType.WebGPUPipes],
    name: "uiClipMesh",
  } as const;

  constructor(private readonly renderer: Renderer) {}

  private meshPipe(): RenderPipe<Mesh> & InstructionPipe<Mesh> {
    return this.renderer.renderPipes.mesh as unknown as RenderPipe<Mesh> & InstructionPipe<Mesh>;
  }

  validateRenderable(mesh: ColorMesh): boolean {
    return this.meshPipe().validateRenderable(mesh as unknown as Mesh);
  }

  addRenderable(mesh: ColorMesh, instructionSet: InstructionSet): void {
    const gpuEntry = (
      mesh as unknown as {
        readonly _gpuData?: Record<number, { readonly meshData?: { batched: boolean } }>;
      }
    )._gpuData?.[this.renderer.uid];
    if (gpuEntry?.meshData && gpuEntry.meshData.batched !== mesh.batched) {
      this.validateRenderable(mesh);
    }
    this.meshPipe().addRenderable(mesh as unknown as Mesh, instructionSet);
  }

  updateRenderable(mesh: ColorMesh): void {
    this.meshPipe().updateRenderable(mesh as unknown as Mesh);
  }

  execute(mesh: ColorMesh): void {
    mesh.onUiClipExecute?.(this.renderer.tick);
    this.meshPipe().execute?.(mesh as unknown as Mesh);
  }

  destroy(): void {}
}

extensions.add(UiClipMeshPipe);
