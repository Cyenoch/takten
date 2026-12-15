import type { AnyAppBuilder } from "@takten/core";

import { Material } from "./material";
import { POST_EFFECTS } from "./post";
import { ShaderParamData } from "./shader";
import { SortGroup, SortOrigin } from "./sorting";
import { RenderTarget2D } from "./target";

/** Every render backend registers the components of the contract with this. */
export function registerRenderComponents(b: AnyAppBuilder): void {
  b.component(
    Material,
    RenderTarget2D,
    SortOrigin,
    SortGroup,
    ...Object.values(POST_EFFECTS),
  ).resource(ShaderParamData);
}
