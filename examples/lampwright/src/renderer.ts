import type { AnyAppBuilder } from "@takten/core";
import type { Layers } from "@takten/render";
import { pixiParticles, pixiRender, pixiText, pixiTilemap, pixiUi } from "@takten/render-pixi";

export const createRenderer = (layers: Layers) => pixiRender({ layers });

export function attachRendererFeatures(app: AnyAppBuilder): void {
  app.use(pixiTilemap()).use(pixiParticles()).use(pixiText()).use(pixiUi());
}
