import type { AnyAppBuilder } from "@takten/core";
import type { Layers } from "@takten/render";
import {
  nativeParticles,
  nativeRender,
  nativeText,
  nativeTilemap,
  nativeUi,
} from "@takten/render-native";

export const createRenderer = (layers: Layers) => nativeRender({ layers });

export function attachRendererFeatures(app: AnyAppBuilder): void {
  app.use(nativeTilemap()).use(nativeParticles()).use(nativeText()).use(nativeUi());
}
