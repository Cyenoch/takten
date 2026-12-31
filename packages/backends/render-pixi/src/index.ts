import { Assets } from "@takten/assets";
import { CurrentApp, type Plugin } from "@takten/core";
import { Platform, type WebGL2Error } from "@takten/platform";
import {
  DEFAULT_LAYERS,
  FRAME_ORDER,
  registerRenderComponents,
  Render,
  spatialAACapabilities,
  type WebGPUError,
} from "@takten/render";
import { Effect, Layer } from "effect";

import { PixiRender, type PixiRenderOptions } from "./backend";
import { createSliceSync } from "./slices";

export {
  PixiRender,
  type PixiPlatform,
  type PixiRenderOptions,
  type SpatialAA,
  type SpatialSSR,
  type SpatialSSIL,
  type AutoExposure,
  type ColorGrade3D,
  type ContactShadows,
  type PixiSync,
  type PixiSyncContext,
} from "./backend";
export { pixiParticles } from "./particles";
export { fluidTextures, openComputeField, type ComputeFluidField } from "./fields";
export { pixiShapes } from "./shapes";
export { pixiSkinnedMeshes } from "./skinnedMeshes";
export { summarizeRenderDiagnostic } from "./stats";
export {
  PixiText,
  pixiText,
  type PixiTextApi,
  type PixiTextOptions,
  type SceneTexts,
} from "./text";
export {
  createMsdfShader,
  ensureNonPremultipliedTexture,
  updateMsdfShader,
  type DistanceFieldKind,
  type MsdfShaderOptions,
} from "./msdf";
export type { NumberFont, NumberLabel, NumberPaint } from "./numbers";
export type { TextNode, TextPaint } from "./textNode";
export type { TextureFilter } from "./textures";
export {
  resolveMultiViewBudget,
  type MultiViewBudget,
  type MultiViewBudgetInput,
  type MultiViewBudgetMode,
} from "./multiViewBudget";
export {
  computeSplitDividerQuads,
  createSplitDividerFeature,
  SplitDividerOverlay,
  type SplitDividerFeature,
  type SplitDividerQuad,
} from "./splitDivider";
export {
  alignLogicalViewport,
  alignNormalizedViewport,
  type AlignedViewport,
  type LogicalRect,
} from "./viewport";
export { pixiUi, type PixiUiOptions } from "./ui";
export { pixiTilemap } from "./tilemap";
export {
  createPrefabPortraitSource,
  isPortraitTextureHandle,
  PrefabPortraitCache,
  PrefabPortraitNotReadyError,
  renderPrefabPortrait,
  type PortraitFit,
  type PortraitOutline,
  type PortraitPadding,
  type PrefabPortraitCacheDeps,
  type PrefabPortraitCacheStats,
  type PrefabPortraitHandle,
  type PrefabPortraitOpaqueBounds,
  type PrefabPortraitOptions,
  type PrefabPortraitSourceLike,
  type PrefabPortraitSourceResult,
  type PrefabPortraitSourceSnapshot,
} from "./prefabPortrait";

/** Draws with PixiJS v8 on WebGL2 or, when asked for, WebGPU. */
export function pixiRender(
  options: PixiRenderOptions = {},
): Plugin<WebGL2Error | WebGPUError, Assets | Platform, Render> {
  return {
    name: "render",
    requires: ["transform", "assets", "sprite"],
    build(b) {
      const graphics3D = b.has("graphics3D");
      registerRenderComponents(b);
      b.provide(Render, {
        backend: "pixi",
        capabilities: {
          deterministic: false,
          rollback: false,
          presentationOnly: true,
          ...(graphics3D && {
            extra: {
              graphics3D,
              spatialPicking: options.spatialPicking !== false,
              spatialWebGPU: options.backend === "webgpu",
              ...spatialAACapabilities(options.aa),
              ...(options.spatialHdr === false && { spatialLdr: true }),
              ...(options.backend === "webgpu" &&
                options.particleCompute && {
                  particleCompute: true,
                  ...(options.fallback === "webgl2" && { webgl2Fallback: true }),
                }),
            },
          }),
        },
        layer: Layer.effect(
          Render,
          Effect.gen(function* () {
            const app = yield* CurrentApp;
            const assets = yield* Assets;
            const platform = yield* Platform;
            const backend = yield* PixiRender.make(
              app,
              assets,
              platform,
              options.layers ?? DEFAULT_LAYERS,
              options,
              undefined,
              graphics3D,
            );
            backend.addSync(createSliceSync, { presentation: true });
            return backend;
          }),
        ),
      });
      b.presentationFrame(
        "render.draw",
        (app) => {
          // This plugin is the one that provided it.
          const backend = app.get(Render) as PixiRender;
          return (frame) => backend.frame(frame.alpha, frame.realDt);
        },
        FRAME_ORDER.draw,
      );
    },
  };
}
