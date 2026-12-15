import * as taktenAnimation from "@takten/animation";
import * as taktenAssets from "@takten/assets";
import * as taktenAudio from "@takten/audio";
import * as taktenCamera from "@takten/camera";
import * as taktenCore from "@takten/core";
import * as taktenDebug from "@takten/debug";
import * as taktenEcs from "@takten/ecs";
import * as taktenEcsEffect from "@takten/ecs/effect";
import * as taktenI18n from "@takten/i18n";
import * as taktenI18nCompiler from "@takten/i18n/compiler";
import * as taktenI18nLocales from "@takten/i18n/locales";
import * as taktenInput from "@takten/input";
import * as taktenLog from "@takten/log";
import * as taktenMath from "@takten/math";
import * as taktenParticles from "@takten/particles";
import * as taktenPlatform from "@takten/platform";
import * as taktenPlatformServices from "@takten/platform-services";
import * as taktenRender from "@takten/render";
import * as taktenRenderPixi from "@takten/render-pixi";
import * as taktenSave from "@takten/save";
import * as taktenScene from "@takten/scene";
import * as taktenSceneRuntime from "@takten/scene/runtime";
import * as taktenShapes from "@takten/shapes";
import * as taktenSignals from "@takten/signals";
import * as taktenSprite from "@takten/sprite";
import * as taktenTables from "@takten/tables";
import * as taktenTablesSchema from "@takten/tables/schema";
import * as taktenText from "@takten/text";
import * as taktenTilemap from "@takten/tilemap";
import * as taktenTimer from "@takten/timer";
import * as taktenTransform from "@takten/transform";
import * as taktenTween from "@takten/tween";
import * as taktenTweenMotion from "@takten/tween/motion";
import * as taktenUi from "@takten/ui";
import * as taktenUiCompose from "@takten/ui/compose";
import * as taktenUiDebug from "@takten/ui/debug";
import * as taktenUiHmr from "@takten/ui/hmr";
import * as taktenUiJsxDevRuntime from "@takten/ui/jsx-dev-runtime";
import * as taktenUiJsxRuntime from "@takten/ui/jsx-runtime";
import * as taktenUiKit from "@takten/ui-kit";
import * as effectRuntime from "effect";

const SHARED_KEY = "__taktenEditorUiShared";

/**
 * Registers the active Editor engine, UI, signals, tables, i18n, rendering, and Effect module
 * singletons onto `globalThis.__taktenEditorUiShared` so compiled TSX preview ESM bundles share
 * exact `Context.Service`, `UiContext`, `Theme`, signals, and HMR instances with the preview host `App`.
 */
export function registerEditorUiSharedRuntime(): void {
  const host = globalThis as Record<string, unknown>;
  const existing = (host[SHARED_KEY] as Record<string, unknown> | undefined) ?? {};
  host[SHARED_KEY] = {
    ...existing,
    effect: effectRuntime,
    "@takten/animation": taktenAnimation,
    "@takten/assets": taktenAssets,
    "@takten/audio": taktenAudio,
    "@takten/camera": taktenCamera,
    "@takten/core": taktenCore,
    "@takten/debug": taktenDebug,
    "@takten/ecs": taktenEcs,
    "@takten/ecs/effect": taktenEcsEffect,
    "@takten/i18n": taktenI18n,
    "@takten/i18n/compiler": taktenI18nCompiler,
    "@takten/i18n/locales": taktenI18nLocales,
    "@takten/input": taktenInput,
    "@takten/log": taktenLog,
    "@takten/math": taktenMath,
    "@takten/particles": taktenParticles,
    "@takten/platform": taktenPlatform,
    "@takten/platform-services": taktenPlatformServices,
    "@takten/render": taktenRender,
    "@takten/render-pixi": taktenRenderPixi,
    "@takten/save": taktenSave,
    "@takten/scene": taktenScene,
    "@takten/scene/runtime": taktenSceneRuntime,
    "@takten/shapes": taktenShapes,
    "@takten/signals": taktenSignals,
    "@takten/sprite": taktenSprite,
    "@takten/tables": taktenTables,
    "@takten/tables/schema": taktenTablesSchema,
    "@takten/text": taktenText,
    "@takten/tilemap": taktenTilemap,
    "@takten/timer": taktenTimer,
    "@takten/transform": taktenTransform,
    "@takten/tween": taktenTween,
    "@takten/tween/motion": taktenTweenMotion,
    "@takten/ui": taktenUi,
    "@takten/ui/compose": taktenUiCompose,
    "@takten/ui/debug": taktenUiDebug,
    "@takten/ui/hmr": taktenUiHmr,
    "@takten/ui/jsx-runtime": taktenUiJsxRuntime,
    "@takten/ui/jsx-dev-runtime": taktenUiJsxDevRuntime,
    "@takten/ui-kit": taktenUiKit,
  };
}
