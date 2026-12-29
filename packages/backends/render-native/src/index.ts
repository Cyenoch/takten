import { Assets } from "@takten/assets";
import { CurrentApp, type Plugin } from "@takten/core";
import { Platform, type PlatformError } from "@takten/platform";
import { NativeHost } from "@takten/platform/native";
import {
  DEFAULT_LAYERS,
  FRAME_ORDER,
  registerRenderComponents,
  Render,
  spatialAACapabilities,
  type Layers,
} from "@takten/render";
import { Effect, FiberMap, Layer } from "effect";

import { NativeRender, type NativeRenderOptions } from "./backend";
import type { NativeSpatialScene } from "./spatialScene";

declare const ENGINE_GRAPHICS3D: boolean | undefined;

export {
  BUILTIN_SHADER_ADDITIVE,
  BUILTIN_SHADER_BATCH,
  BUILTIN_SHADER_MATERIAL_ADD,
  BUILTIN_SHADER_MATERIAL_MULTIPLY,
  BUILTIN_SHADER_MATERIAL_NORMAL,
  BUILTIN_SHADER_MATERIAL_SCREEN,
  BUILTIN_SHADER_UI_SDF,
  CMD_KIND_CLEAR_SCISSOR,
  CMD_KIND_DRAW_INDEXED,
  CMD_KIND_SCISSOR,
  CMD_KIND_SET_CUSTOM,
  CMD_KIND_SET_GLOBALS,
  CMD_KIND_SET_RENDER_TARGET,
  CMD_KIND_SET_VIEWPORT,
  CMD_STRIDE_WORDS,
  CUSTOM_UBO_MAX_FLOATS,
  CUSTOM_UBO_SLOTS,
  FIRST_CUSTOM_SHADER_ID,
  GLYPH_ATLAS_TEX_ID,
  GLOBALS_ALIGN_BYTES,
  GLOBALS_UBO_BYTES,
  GLOBALS_UBO_FLOATS,
  NativeBatchBuffer,
  packRgbaU32,
  SDF_VERTEX_STRIDE_BYTES,
  SDF_VERTEX_STRIDE_FLOATS,
  SHADER_FLAG_ADDITIVE,
  SHADER_FLAG_BLEND_MULTIPLY,
  SHADER_FLAG_BLEND_SCREEN,
  SHADER_FLAG_CUSTOM_GLSL,
  SHADER_FLAG_UI_SDF,
  VERTEX_STRIDE_BYTES,
  VERTEX_STRIDE_WORDS,
  WHITE_TEX_ID,
  writeGlobalUniforms,
} from "./batch";
export { buildCustomFragmentGlsl, customShaderFlagsForBlend } from "./customShader";
export type { NativeSurfaceProgram } from "./spatialGpu";
export {
  NativeRender,
  type NativeContributor,
  type NativeDrawItem,
  type NativeOffscreenPass,
  type NativeRenderOptions,
  type NativeTextureEntry,
} from "./backend";
export {
  createPrefabPortraitSource,
  isPortraitTextureHandle,
  NativePrefabPortraitCache,
  PrefabPortraitNotReadyError,
  type NativePrefabPortraitCacheOptions,
  type NativePrefabPortraitHandle,
  type PortraitFit,
  type PortraitOutline,
  type PortraitPadding,
  type PrefabPortraitCacheStats,
  type PrefabPortraitOpaqueBounds,
  type PrefabPortraitOptions,
  type PrefabPortraitSourceLike,
  type PrefabPortraitSourceResult,
  type PrefabPortraitSourceSnapshot,
} from "./prefabPortrait";
export { batchWgsl, GLOBALS } from "./batcher.wgsl";
export { UI_SDF_WGSL } from "./uiSdf.wgsl";
export { nativeParticles } from "./particles";
export { nativeShapes } from "./shapes";
export { drawNativeTextLayout, nativeText, type NativeTextDrawOptions } from "./text";
export { nativeTilemap } from "./tilemap";
export { nativeUi, type NativeUiOptions } from "./ui";

export interface NativeRenderPluginOptions extends NativeRenderOptions {
  readonly layers?: Layers;
}

/**
 * Pure-native `wgpu` render backend plugin backed by `libtakten_native.{dylib,so,dll}`.
 * Zero `pixi.js` and zero DOM dependencies.
 */
export function nativeRender(
  options: NativeRenderPluginOptions = {},
): Plugin<PlatformError, Assets | NativeHost | Platform, Render> {
  return {
    name: "render",
    requires: ["transform", "assets", "sprite"],
    build(b) {
      const graphics3D = b.has("graphics3D");
      registerRenderComponents(b);
      b.provide(Render, {
        backend: "native",
        capabilities: {
          deterministic: false,
          rollback: false,
          presentationOnly: true,
          ...(graphics3D && { extra: { graphics3D, ...spatialAACapabilities(options.aa) } }),
        },
        layer: Layer.effect(
          Render,
          Effect.gen(function* () {
            const app = yield* CurrentApp;
            const assets = yield* Assets;
            const platform = yield* Platform;
            const nativeHost = yield* NativeHost;
            let scene: NativeSpatialScene | undefined;
            if (graphics3D) {
              if (typeof ENGINE_GRAPHICS3D !== "undefined" && !ENGINE_GRAPHICS3D) {
                throw new Error("[render-native] graphics3D() was excluded by this build");
              }
              if (typeof ENGINE_GRAPHICS3D === "undefined" || ENGINE_GRAPHICS3D) {
                const { makeNativeScene } = yield* Effect.promise(() => import("./spatialScene"));
                scene = yield* makeNativeScene(
                  app,
                  assets,
                  platform,
                  nativeHost,
                  options.surfacePrograms,
                  options.aa,
                );
              }
            }
            const pageFibers = yield* FiberMap.make<string>();
            const runPageFiber = yield* FiberMap.runtime(pageFibers)<never>();
            const vp = platform.getViewport();
            const backend = new NativeRender(
              app,
              nativeHost.bindings,
              nativeHost.ptr,
              {
                ...options,
                layers: options.layers ?? DEFAULT_LAYERS,
              },
              nativeHost,
              scene,
            );
            yield* Effect.addFinalizer(() => Effect.sync(() => backend.dispose()));
            backend.resize(vp.width, vp.height, vp.devicePixelRatio);
            backend.bindAssets(assets, platform, runPageFiber);
            const stopResize = platform.onResize((next) => {
              backend.resize(next.width, next.height, next.devicePixelRatio);
            });
            yield* Effect.addFinalizer(() => Effect.sync(stopResize));
            return backend;
          }),
        ),
      });
      b.presentationFrame(
        "render.draw",
        (app) => {
          const backend = app.get(Render) as NativeRender;
          return (frame) => backend.frame(frame.alpha, frame.realDt);
        },
        FRAME_ORDER.draw,
      );
    },
  };
}
