import type { AnyAppBuilder } from "@takten/core";
import { nativeRender, nativeText, nativeUi } from "@takten/render-native";
export { DEFAULT_LAYERS as layers } from "@takten/render";

export const renderer = () => nativeRender();
export const stage = () => undefined;

export function attach(builder: AnyAppBuilder) {
  builder.use(nativeText()).use(nativeUi());
}
