import type { QualityTier } from "@takten/render";
import {
  ExtensionType,
  extensions,
  Geometry,
  Shader,
  State,
  Texture,
  UniformGroup,
  ViewContainer,
  type BindState,
  type Instruction,
  type InstructionSet,
  type Renderer,
  type RenderTexture,
  type TextureSource,
} from "pixi.js";

import { activeDiagnostic } from "./diagnostics";
import { canvasGroupPipe, type BackdropGroupLayer } from "./groupFade";
import { drawQuadInPass, unitQuad } from "./pass";
import { TargetPool } from "./pool";
import { programs, setTexture, textureResources } from "./programs";
import { resolveUiClip, type UiClipState } from "./uiSdfPipe";
import { SD_ROUNDED_BOX_GLSL } from "./uiSdfShader";

const NAME = "uiBackdropBlur";
const TRANSPARENT: [number, number, number, number] = [0, 0, 0, 0];
const ZERO_OFFSET = { x: 0, y: 0 };

const UI_BLUR_PASS_GL_VERTEX = `#version 300 es
in vec2 aPosition;
uniform mat3 uProjectionMatrix;
layout(std140) uniform passValues {
  vec4 uUvRect;
  vec4 uUvClamp;
  vec2 uTexel;
  float uOffset;
};
out vec2 vUv;
void main() {
  vUv = uUvRect.xy + aPosition * uUvRect.zw;
  float up = sign(uProjectionMatrix[1][1]);
  gl_Position = vec4(aPosition.x * 2.0 - 1.0, (aPosition.y * 2.0 - 1.0) * up, 0.0, 1.0);
}`;

export const UI_BLUR_DOWN_GL = `#version 300 es
precision highp float;
in vec2 vUv;
uniform sampler2D uTexture;
layout(std140) uniform passValues {
  vec4 uUvRect;
  vec4 uUvClamp;
  vec2 uTexel;
  float uOffset;
};
out vec4 finalColor;
void main() {
  if (uOffset < -0.25) {
    finalColor = texture(uTexture, clamp(vUv, uUvClamp.xy, uUvClamp.zw));
    return;
  }
  vec2 d = uTexel * (0.5 + uOffset);
  vec4 sum = texture(uTexture, clamp(vUv, uUvClamp.xy, uUvClamp.zw)) * 4.0;
  sum += texture(uTexture, clamp(vUv + vec2(-d.x, -d.y), uUvClamp.xy, uUvClamp.zw));
  sum += texture(uTexture, clamp(vUv + vec2( d.x, -d.y), uUvClamp.xy, uUvClamp.zw));
  sum += texture(uTexture, clamp(vUv + vec2(-d.x,  d.y), uUvClamp.xy, uUvClamp.zw));
  sum += texture(uTexture, clamp(vUv + vec2( d.x,  d.y), uUvClamp.xy, uUvClamp.zw));
  finalColor = sum * 0.125;
}`;

export const UI_BLUR_UP_GL = `#version 300 es
precision highp float;
in vec2 vUv;
uniform sampler2D uTexture;
layout(std140) uniform passValues {
  vec4 uUvRect;
  vec4 uUvClamp;
  vec2 uTexel;
  float uOffset;
};
out vec4 finalColor;
void main() {
  vec2 d = uTexel * (0.5 + uOffset);
  vec4 sum = vec4(0.0);
  sum += texture(uTexture, clamp(vUv + vec2(-d.x * 2.0, 0.0), uUvClamp.xy, uUvClamp.zw));
  sum += texture(uTexture, clamp(vUv + vec2( d.x * 2.0, 0.0), uUvClamp.xy, uUvClamp.zw));
  sum += texture(uTexture, clamp(vUv + vec2(0.0, -d.y * 2.0), uUvClamp.xy, uUvClamp.zw));
  sum += texture(uTexture, clamp(vUv + vec2(0.0,  d.y * 2.0), uUvClamp.xy, uUvClamp.zw));
  sum += texture(uTexture, clamp(vUv + vec2(-d.x, -d.y), uUvClamp.xy, uUvClamp.zw)) * 2.0;
  sum += texture(uTexture, clamp(vUv + vec2( d.x, -d.y), uUvClamp.xy, uUvClamp.zw)) * 2.0;
  sum += texture(uTexture, clamp(vUv + vec2(-d.x,  d.y), uUvClamp.xy, uUvClamp.zw)) * 2.0;
  sum += texture(uTexture, clamp(vUv + vec2( d.x,  d.y), uUvClamp.xy, uUvClamp.zw)) * 2.0;
  finalColor = sum * (1.0 / 12.0);
}`;

export const UI_BLUR_COMPOSITE_GL_VERTEX = `#version 300 es
in vec2 aPosition;
uniform mat3 uProjectionMatrix;
uniform mat3 uWorldTransformMatrix;
layout(std140) uniform uiBlurCompositeValues {
  vec4 uMatrix;
  vec4 uMoveSize;
  vec4 uRadii;
  vec4 uClipRect;
  vec4 uClipRadii;
  vec4 uResultUv;
  vec4 uResultClamp;
  vec4 uAlpha;
};
out vec4 vCoords;
out vec2 vScreenUv;
void main() {
  vec2 localPos = aPosition * uMoveSize.zw;
  vec2 groupPos = mat2(uMatrix.xy, uMatrix.zw) * aPosition + uMoveSize.xy;
  vec2 clipHalf = uClipRect.zw * 0.5;
  vec2 clipPos = groupPos - (uClipRect.xy + clipHalf);
  vCoords = vec4(localPos, clipPos);
  vec2 p = (uProjectionMatrix * uWorldTransformMatrix * vec3(groupPos, 1.0)).xy;
  vScreenUv = vec2(p.x, p.y * sign(uProjectionMatrix[1][1])) * 0.5 + 0.5;
  gl_Position = vec4(p, 0.0, 1.0);
}`;

export const UI_BLUR_COMPOSITE_GL_FRAGMENT = `#version 300 es
precision highp float;
in vec4 vCoords;
in vec2 vScreenUv;
uniform sampler2D uTexture;
uniform vec4 uWorldColorAlpha;
layout(std140) uniform uiBlurCompositeValues {
  vec4 uMatrix;
  vec4 uMoveSize;
  vec4 uRadii;
  vec4 uClipRect;
  vec4 uClipRadii;
  vec4 uResultUv;
  vec4 uResultClamp;
  vec4 uAlpha;
};
out vec4 finalColor;

${SD_ROUNDED_BOX_GLSL}

void main() {
  vec2 dxLocal = dFdx(vCoords.xy);
  vec2 dyLocal = dFdy(vCoords.xy);
  float localPerPx = max(0.5 * (length(vec2(dxLocal.x, dyLocal.x)) + length(vec2(dxLocal.y, dyLocal.y))), 1e-6);
  vec2 dxClip = dFdx(vCoords.zw);
  vec2 dyClip = dFdy(vCoords.zw);
  float clipPerPx = max(sqrt(0.5 * (dot(dxClip, dxClip) + dot(dyClip, dyClip))), 1e-6);

  vec2 boxHalf = uMoveSize.zw * 0.5;
  float dBox = sdRoundedBox(vCoords.xy - boxHalf, boxHalf, uRadii);
  float boxCov = clamp(0.5 - dBox / localPerPx, 0.0, 1.0);
  float dClip = sdRoundedBox(vCoords.zw, uClipRect.zw * 0.5, uClipRadii);
  float clipCov = clamp(0.5 - dClip / clipPerPx, 0.0, 1.0);
  float cov = boxCov * clipCov;
  if (cov <= 0.0) {
    finalColor = vec4(0.0);
    return;
  }
  vec2 uv = clamp(vScreenUv * uResultUv.xy, uResultClamp.xy, uResultClamp.zw);
  vec4 blurSample = texture(uTexture, uv);
  finalColor = blurSample * (uAlpha.x * cov * uWorldColorAlpha.a);
}`;

export const uiBlurCompositeUniforms = () => ({
  uMatrix: { value: new Float32Array(4), type: "vec4<f32>" as const },
  uMoveSize: { value: new Float32Array(4), type: "vec4<f32>" as const },
  uRadii: { value: new Float32Array(4), type: "vec4<f32>" as const },
  uClipRect: { value: new Float32Array(4), type: "vec4<f32>" as const },
  uClipRadii: { value: new Float32Array(4), type: "vec4<f32>" as const },
  uResultUv: { value: new Float32Array([1, 1, 0, 0]), type: "vec4<f32>" as const },
  uResultClamp: { value: new Float32Array([0, 0, 1, 1]), type: "vec4<f32>" as const },
  uAlpha: { value: new Float32Array(4), type: "vec4<f32>" as const },
});

const blurPassUniforms = () => ({
  uUvRect: { value: new Float32Array([0, 0, 1, 1]), type: "vec4<f32>" as const },
  uUvClamp: { value: new Float32Array([0, 0, 1, 1]), type: "vec4<f32>" as const },
  uTexel: { value: new Float32Array(2), type: "vec2<f32>" as const },
  uOffset: { value: 0, type: "f32" as const },
});

function writeSubrectUvs(
  group: UniformGroup<ReturnType<typeof blurPassUniforms>>,
  srcW: number,
  srcH: number,
  pxX: number,
  pxY: number,
  pxW: number,
  pxH: number,
  offset: number,
): void {
  const safeW = Math.max(1, srcW);
  const safeH = Math.max(1, srcH);
  const u0 = pxX / safeW;
  const v0 = pxY / safeH;
  const uw = pxW / safeW;
  const vh = pxH / safeH;
  const hx = 0.5 / safeW;
  const hy = 0.5 / safeH;
  const u = group.uniforms as {
    uUvRect: Float32Array;
    uUvClamp: Float32Array;
    uTexel: Float32Array;
    uOffset: number;
  };
  u.uUvRect[0] = u0;
  u.uUvRect[1] = v0;
  u.uUvRect[2] = uw;
  u.uUvRect[3] = vh;
  u.uUvClamp[0] = Math.min(u0 + hx, u0 + uw * 0.5);
  u.uUvClamp[1] = Math.min(v0 + hy, v0 + vh * 0.5);
  u.uUvClamp[2] = Math.max(u0 + uw - hx, u0 + uw * 0.5);
  u.uUvClamp[3] = Math.max(v0 + vh - hy, v0 + vh * 0.5);
  u.uTexel[0] = 1 / safeW;
  u.uTexel[1] = 1 / safeH;
  u.uOffset = offset;
}

/** Frosted-glass backdrop blur region attached behind a `UiNode` when `backdropBlur > 0`. */
export class UiBackdropBlurNode extends ViewContainer {
  override readonly renderPipeId = NAME;
  readonly batched = false;
  boxW = 0;
  boxH = 0;
  rTL = 0;
  rTR = 0;
  rBR = 0;
  rBL = 0;
  blurRadius = 0;
  activeClip: UiClipState | undefined;

  constructor(label = "backdropBlur") {
    super({ label });
  }

  protected override updateBounds(): void {
    this._bounds.set(0, 0, this.boxW, this.boxH);
  }
}

interface BlurInstruction extends Instruction {
  readonly renderPipeId: typeof NAME;
  readonly node: UiBackdropBlurNode;
}

/**
 * Dual-Kawase half/quarter-res backdrop blur pipe backed by `TargetPool` and gated by `QualityTier`.
 * Encodes all intermediate subpasses directly into the active render pass (non-reentrant on WebGL2 & WebGPU).
 */
export class UiBackdropBlurPipe {
  static extension = {
    type: [ExtensionType.WebGLPipes, ExtensionType.WebGPUPipes],
    name: NAME,
  } as const;

  private quality: QualityTier = "high";
  private externalPool: TargetPool | undefined;
  private ownPool: TargetPool | undefined;
  private quadGeometry: Geometry | undefined;
  private downShader: Shader | undefined;
  private upShader: Shader | undefined;
  private passUniforms: UniformGroup<ReturnType<typeof blurPassUniforms>> | undefined;
  private readonly passUboPool: UniformGroup<ReturnType<typeof blurPassUniforms>>[] = [];
  private passUboCursor = 0;
  private readonly passCopyState = State.for2d();
  private readonly passOverwriteState = State.for2d();
  private compositeShader: Shader | undefined;
  private compositeUniforms: UniformGroup<ReturnType<typeof uiBlurCompositeUniforms>> | undefined;
  private readonly compositeUboPool: UniformGroup<ReturnType<typeof uiBlurCompositeUniforms>>[] =
    [];
  private compositeUboCursor = 0;
  private readonly compositeState = State.for2d();
  private readonly savedBindState: BindState = {
    target: Texture.EMPTY,
    frame: undefined as never,
    mipLevel: 0,
    layer: 0,
    flipY: false,
  };
  private readonly layerScratch: BackdropGroupLayer[] = [];
  private readonly instructionPool: BlurInstruction[] = [];
  private instructionCursor = 0;

  constructor(private readonly renderer: Renderer) {
    this.passOverwriteState.blendMode = "none";
    this.passCopyState.blendMode = "normal";
    this.compositeState.blendMode = "normal";
    renderer.runners.renderEnd.add(this);
    renderer.runners.contextChange?.add(this);
  }

  setQuality(tier: QualityTier): void {
    this.quality = tier;
  }

  setPool(pool: TargetPool | undefined): void {
    this.externalPool = pool;
  }

  renderEnd(): void {
    this.instructionCursor = 0;
    this.passUboCursor = 0;
    this.compositeUboCursor = 0;
  }

  contextChange(): void {
    this.ownPool?.dispose();
    this.ownPool = undefined;
  }

  addRenderable(node: UiBackdropBlurNode, instructions: InstructionSet): void {
    if (this.quality === "low" || node.blurRadius <= 0 || node.boxW <= 0 || node.boxH <= 0) {
      return;
    }
    this.renderer.renderPipes.batch.break(instructions);
    let instr = this.instructionPool[this.instructionCursor];
    if (!instr) {
      instr = { renderPipeId: NAME, node, canBundle: false } as BlurInstruction;
      this.instructionPool.push(instr);
    } else {
      (instr as { node: UiBackdropBlurNode }).node = node;
    }
    this.instructionCursor++;
    instructions.add(instr);
  }

  updateRenderable(): void {}
  validateRenderable(): boolean {
    return false;
  }

  execute(instruction: BlurInstruction): void {
    const { node } = instruction;
    if (this.quality === "low" || node.blurRadius <= 0 || node.boxW <= 0 || node.boxH <= 0) {
      return;
    }
    const { renderer } = this;
    const outerTarget = renderer.renderTarget.renderTarget;
    if (!outerTarget || outerTarget.isRoot) return;
    const outerSource = outerTarget.colorTexture;
    if (!outerSource) return;

    const pool = this.activePool();
    const outerViewport = renderer.renderTarget.viewport;
    const resolution = outerSource._resolution || 1;
    const format = outerSource.format;
    const vpPxW = Math.max(1, outerViewport.width);
    const vpPxH = Math.max(1, outerViewport.height);
    const vpLogicalW = Math.max(1, vpPxW / resolution);
    const vpLogicalH = Math.max(1, vpPxH / resolution);

    this.ensureShaders();
    const down = this.downShader!;
    const up = this.upShader!;
    const passGroup = this.passUniforms!;
    const offset = Math.min(8, Math.max(0.5, node.blurRadius * 0.25));

    let snapshotRt: RenderTexture | undefined;
    let halfRt: RenderTexture | undefined;
    let quarterRt: RenderTexture | undefined;
    let pushedUniforms = false;
    let reboundSaved = false;
    let subpasses = 0;

    renderer.renderTarget.getBindState(this.savedBindState);
    renderer.renderTarget.finishRenderPass();

    try {
      // When inside an enclosing CanvasGroup, composite the underlying scene + group RTs before sampling.
      const groupPipe = canvasGroupPipe(renderer);
      const groupDepth = groupPipe ? groupPipe.fillActiveBackdropLayers(this.layerScratch) : 0;
      let inputSource: TextureSource = outerSource;
      let inVpX = outerViewport.x;
      let inVpY = outerViewport.y;
      let inVpW = vpPxW;
      let inVpH = vpPxH;

      if (groupDepth > 0) {
        snapshotRt = pool.acquire({
          width: vpLogicalW,
          height: vpLogicalH,
          resolution,
          format,
          scaleMode: "linear",
        });
        const topLayer = this.layerScratch[groupDepth - 1]!;
        const innerX = topLayer.offsetX;
        const innerY = topLayer.offsetY;

        renderer.renderTarget.bind({ target: snapshotRt, clear: true, clearColor: TRANSPARENT });
        renderer.globalUniforms.push({ offset: ZERO_OFFSET, worldColor: 0xffffffff });
        pushedUniforms = true;

        const base = this.layerScratch[0]!;
        if (base.outerSource) {
          writeSubrectUvs(
            passGroup,
            base.outerSource.pixelWidth,
            base.outerSource.pixelHeight,
            base.outerVpX + (innerX - base.outerOffsetX) * base.outerRes,
            base.outerVpY + (innerY - base.outerOffsetY) * base.outerRes,
            vpLogicalW * base.outerRes,
            vpLogicalH * base.outerRes,
            -1,
          );
          this.encodePassQuad(down, base.outerSource, this.passOverwriteState);
          subpasses++;
        }
        for (let i = 0; i < groupDepth; i++) {
          const layer = this.layerScratch[i]!;
          if (!layer.rt) continue;
          const layerRes = layer.rt.source._resolution || resolution;
          writeSubrectUvs(
            passGroup,
            layer.rt.source.pixelWidth,
            layer.rt.source.pixelHeight,
            (innerX - layer.offsetX) * layerRes,
            (innerY - layer.offsetY) * layerRes,
            vpLogicalW * layerRes,
            vpLogicalH * layerRes,
            -1,
          );
          this.encodePassQuad(down, layer.rt.source, this.passCopyState);
          subpasses++;
        }

        renderer.renderTarget.finishRenderPass();
        renderer.globalUniforms.pop();
        pushedUniforms = false;

        inputSource = snapshotRt.source;
        inVpX = 0;
        inVpY = 0;
        inVpW = Math.round(vpLogicalW * resolution);
        inVpH = Math.round(vpLogicalH * resolution);
      }

      let blurResult: RenderTexture;
      let blurUsedW: number;
      let blurUsedH: number;

      if (this.quality === "medium") {
        const qw = Math.max(1, Math.round(vpLogicalW * 0.25));
        const qh = Math.max(1, Math.round(vpLogicalH * 0.25));
        quarterRt = pool.acquire({
          width: qw,
          height: qh,
          resolution,
          format,
          scaleMode: "linear",
        });
        writeSubrectUvs(
          passGroup,
          inputSource.pixelWidth,
          inputSource.pixelHeight,
          inVpX,
          inVpY,
          inVpW,
          inVpH,
          offset,
        );
        renderer.renderTarget.bind({ target: quarterRt, clear: true, clearColor: TRANSPARENT });
        renderer.globalUniforms.push({ offset: ZERO_OFFSET, worldColor: 0xffffffff });
        pushedUniforms = true;
        this.encodePassQuad(down, inputSource, this.passOverwriteState);
        renderer.renderTarget.finishRenderPass();
        renderer.globalUniforms.pop();
        pushedUniforms = false;
        subpasses++;
        blurResult = quarterRt;
        blurUsedW = Math.round(qw * (quarterRt.source._resolution || resolution));
        blurUsedH = Math.round(qh * (quarterRt.source._resolution || resolution));
      } else {
        const hw = Math.max(1, Math.round(vpLogicalW * 0.5));
        const hh = Math.max(1, Math.round(vpLogicalH * 0.5));
        const qw = Math.max(1, Math.round(hw * 0.5));
        const qh = Math.max(1, Math.round(hh * 0.5));
        halfRt = pool.acquire({ width: hw, height: hh, resolution, format, scaleMode: "linear" });
        quarterRt = pool.acquire({
          width: qw,
          height: qh,
          resolution,
          format,
          scaleMode: "linear",
        });
        const halfRes = halfRt.source._resolution || resolution;
        const quarterRes = quarterRt.source._resolution || resolution;
        const halfUsedW = Math.round(hw * halfRes);
        const halfUsedH = Math.round(hh * halfRes);
        const quarterUsedW = Math.round(qw * quarterRes);
        const quarterUsedH = Math.round(qh * quarterRes);

        writeSubrectUvs(
          passGroup,
          inputSource.pixelWidth,
          inputSource.pixelHeight,
          inVpX,
          inVpY,
          inVpW,
          inVpH,
          offset,
        );
        renderer.renderTarget.bind({ target: halfRt, clear: true, clearColor: TRANSPARENT });
        renderer.globalUniforms.push({ offset: ZERO_OFFSET, worldColor: 0xffffffff });
        pushedUniforms = true;
        this.encodePassQuad(down, inputSource, this.passOverwriteState);
        renderer.renderTarget.finishRenderPass();
        renderer.globalUniforms.pop();
        pushedUniforms = false;
        subpasses++;

        writeSubrectUvs(
          passGroup,
          halfRt.source.pixelWidth,
          halfRt.source.pixelHeight,
          0,
          0,
          halfUsedW,
          halfUsedH,
          offset,
        );
        renderer.renderTarget.bind({ target: quarterRt, clear: true, clearColor: TRANSPARENT });
        renderer.globalUniforms.push({ offset: ZERO_OFFSET, worldColor: 0xffffffff });
        pushedUniforms = true;
        this.encodePassQuad(down, halfRt.source, this.passOverwriteState);
        renderer.renderTarget.finishRenderPass();
        renderer.globalUniforms.pop();
        pushedUniforms = false;
        subpasses++;

        writeSubrectUvs(
          passGroup,
          quarterRt.source.pixelWidth,
          quarterRt.source.pixelHeight,
          0,
          0,
          quarterUsedW,
          quarterUsedH,
          offset,
        );
        renderer.renderTarget.bind({ target: halfRt, clear: true, clearColor: TRANSPARENT });
        renderer.globalUniforms.push({ offset: ZERO_OFFSET, worldColor: 0xffffffff });
        pushedUniforms = true;
        this.encodePassQuad(up, quarterRt.source, this.passOverwriteState);
        renderer.renderTarget.finishRenderPass();
        renderer.globalUniforms.pop();
        pushedUniforms = false;
        subpasses++;

        blurResult = halfRt;
        blurUsedW = halfUsedW;
        blurUsedH = halfUsedH;
      }

      renderer.renderTarget.bind({
        target: this.savedBindState.target,
        frame: this.savedBindState.frame,
        mipLevel: this.savedBindState.mipLevel,
        layer: this.savedBindState.layer,
        flipY: this.savedBindState.flipY,
        clear: false,
      });
      reboundSaved = true;

      this.drawComposite(node, blurResult, blurUsedW, blurUsedH);
      activeDiagnostic(renderer)?.onUiBackdropBlurExecute(
        node.boxW,
        node.boxH,
        this.quality,
        subpasses,
      );
    } finally {
      if (pushedUniforms) {
        renderer.renderTarget.finishRenderPass();
        renderer.globalUniforms.pop();
      }
      if (!reboundSaved) {
        renderer.renderTarget.bind({
          target: this.savedBindState.target,
          frame: this.savedBindState.frame,
          mipLevel: this.savedBindState.mipLevel,
          layer: this.savedBindState.layer,
          flipY: this.savedBindState.flipY,
          clear: false,
        });
      }
      if (snapshotRt) pool.release(snapshotRt);
      if (halfRt) pool.release(halfRt);
      if (quarterRt) pool.release(quarterRt);
    }
  }

  destroy(): void {
    this.quadGeometry?.destroy(true);
    this.quadGeometry = undefined;
    this.downShader?.destroy();
    this.downShader = undefined;
    this.upShader?.destroy();
    this.upShader = undefined;
    this.passUniforms?.buffer?.destroy();
    this.passUniforms = undefined;
    for (const g of this.passUboPool) g.buffer?.destroy();
    this.passUboPool.length = 0;
    this.compositeShader?.destroy();
    this.compositeShader = undefined;
    this.compositeUniforms?.buffer?.destroy();
    this.compositeUniforms = undefined;
    for (const g of this.compositeUboPool) g.buffer?.destroy();
    this.compositeUboPool.length = 0;
    this.ownPool?.dispose();
    this.ownPool = undefined;
    this.externalPool = undefined;
  }

  private activePool(): TargetPool {
    return (this.externalPool ??= this.ownPool ?? (this.ownPool = new TargetPool()));
  }

  private ensureShaders(): void {
    if (!this.quadGeometry) {
      this.quadGeometry = new Geometry({
        attributes: { aPosition: { buffer: unitQuad(), format: "float32x2" } },
        topology: "triangle-strip",
      });
    }
    if (!this.passUniforms || !this.downShader || !this.upShader) {
      const uniforms = blurPassUniforms();
      this.passUniforms = new UniformGroup(uniforms, { ubo: true });
      this.downShader = new Shader({
        ...programs(
          "ui-blur-down",
          { vertex: UI_BLUR_PASS_GL_VERTEX, fragment: UI_BLUR_DOWN_GL },
          (code) => code.uiBlurPassWgsl(code.UI_BLUR_DOWN_WGSL, uniforms),
        ),
        resources: {
          passValues: this.passUniforms,
          ...textureResources("uTexture", Texture.EMPTY.source),
        },
      });
      this.upShader = new Shader({
        ...programs(
          "ui-blur-up",
          { vertex: UI_BLUR_PASS_GL_VERTEX, fragment: UI_BLUR_UP_GL },
          (code) => code.uiBlurPassWgsl(code.UI_BLUR_UP_WGSL, uniforms),
        ),
        resources: {
          passValues: this.passUniforms,
          ...textureResources("uTexture", Texture.EMPTY.source),
        },
      });
    }
    if (!this.compositeShader || !this.compositeUniforms) {
      const uniforms = uiBlurCompositeUniforms();
      this.compositeUniforms = new UniformGroup(uniforms, { ubo: true });
      this.compositeShader = new Shader({
        ...programs(
          "ui-blur-composite",
          { vertex: UI_BLUR_COMPOSITE_GL_VERTEX, fragment: UI_BLUR_COMPOSITE_GL_FRAGMENT },
          (code) => code.uiBlurCompositeWgsl(uniforms),
        ),
        resources: {
          uiBlurCompositeValues: this.compositeUniforms,
          ...textureResources("uTexture", Texture.EMPTY.source),
        },
      });
    }
  }

  private encodePassQuad(shader: Shader, source: TextureSource, state: State): void {
    setTexture(shader, "uTexture", source);
    try {
      this.passUboCursor = drawQuadInPass(
        this.renderer,
        this.quadGeometry!,
        shader,
        state,
        "passValues",
        this.passUniforms!,
        this.passUboPool,
        this.passUboCursor,
        blurPassUniforms,
      );
    } finally {
      setTexture(shader, "uTexture", Texture.EMPTY.source);
    }
  }

  private drawComposite(
    node: UiBackdropBlurNode,
    blurResult: RenderTexture,
    usedPxW: number,
    usedPxH: number,
  ): void {
    const shader = this.compositeShader!;
    const group = this.compositeUniforms!;
    const u = group.uniforms as {
      uMatrix: Float32Array;
      uMoveSize: Float32Array;
      uRadii: Float32Array;
      uClipRect: Float32Array;
      uClipRadii: Float32Array;
      uResultUv: Float32Array;
      uResultClamp: Float32Array;
      uAlpha: Float32Array;
    };
    const gt = node.groupTransform;
    u.uMatrix[0] = gt.a * node.boxW;
    u.uMatrix[1] = gt.b * node.boxW;
    u.uMatrix[2] = gt.c * node.boxH;
    u.uMatrix[3] = gt.d * node.boxH;
    u.uMoveSize[0] = gt.tx;
    u.uMoveSize[1] = gt.ty;
    u.uMoveSize[2] = node.boxW;
    u.uMoveSize[3] = node.boxH;
    u.uRadii[0] = node.rTL;
    u.uRadii[1] = node.rTR;
    u.uRadii[2] = node.rBR;
    u.uRadii[3] = node.rBL;
    if (node.activeClip) {
      const c = resolveUiClip(node.activeClip, this.renderer.tick);
      u.uClipRect[0] = c.x;
      u.uClipRect[1] = c.y;
      u.uClipRect[2] = c.w;
      u.uClipRect[3] = c.h;
      u.uClipRadii[0] = c.rTL;
      u.uClipRadii[1] = c.rTR;
      u.uClipRadii[2] = c.rBR;
      u.uClipRadii[3] = c.rBL;
    } else {
      u.uClipRect[0] = -1e6;
      u.uClipRect[1] = -1e6;
      u.uClipRect[2] = 2e6;
      u.uClipRect[3] = 2e6;
      u.uClipRadii.fill(0);
    }
    const resW = Math.max(1, blurResult.source.pixelWidth);
    const resH = Math.max(1, blurResult.source.pixelHeight);
    const usedU = Math.min(1, usedPxW / resW);
    const usedV = Math.min(1, usedPxH / resH);
    const hx = 0.5 / resW;
    const hy = 0.5 / resH;
    u.uResultUv[0] = usedU;
    u.uResultUv[1] = usedV;
    u.uResultUv[2] = 0;
    u.uResultUv[3] = 0;
    u.uResultClamp[0] = Math.min(hx, usedU * 0.5);
    u.uResultClamp[1] = Math.min(hy, usedV * 0.5);
    u.uResultClamp[2] = Math.max(usedU - hx, usedU * 0.5);
    u.uResultClamp[3] = Math.max(usedV - hy, usedV * 0.5);
    u.uAlpha[0] = ((node.groupColorAlpha >>> 24) & 0xff) / 255;

    setTexture(shader, "uTexture", blurResult.source);
    try {
      this.compositeUboCursor = drawQuadInPass(
        this.renderer,
        this.quadGeometry!,
        shader,
        this.compositeState,
        "uiBlurCompositeValues",
        group,
        this.compositeUboPool,
        this.compositeUboCursor,
        uiBlurCompositeUniforms,
      );
    } finally {
      setTexture(shader, "uTexture", Texture.EMPTY.source);
    }
  }
}

export function uiBackdropBlurPipe(renderer: Renderer): UiBackdropBlurPipe | undefined {
  return (
    renderer.renderPipes as unknown as Record<string, UiBackdropBlurPipe | undefined> | undefined
  )?.[NAME];
}

extensions.add(UiBackdropBlurPipe);
