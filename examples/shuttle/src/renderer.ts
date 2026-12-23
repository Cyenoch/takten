import { pixiRender } from "@takten/render-pixi";

export const renderer = () => pixiRender({ antialias: true });
export { pixiShapes as drawShapes } from "@takten/render-pixi";
