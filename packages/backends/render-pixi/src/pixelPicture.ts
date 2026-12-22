import type { LayerDef, View2D } from "@takten/render";
import { mat2d, type Vec2 } from "@takten/math";
import type { Renderer, Texture } from "pixi.js";

import { FullscreenPass, type PassFragment } from "./pass";

/** Width and height go in steps of this, so that a camera that zooms or turns does not need a new texture each frame. */
const SIZE_STEP = 32;
/**
 * Pictures of an odd size have their edges in the middle of a pixel when they stand on a whole one. Rounding would then
 * decide row by row which pixels they cover; this far to the side it is always the same one.
 */
const OFF_CENTRE = 1 / 128;

/** A view drawn pixel by pixel of its art: the small picture, and how the viewport lies on it. */
export interface PixelGrid {
  /** Draws the small picture: its units are its pixels, and it stands on whole ones of the world. */
  readonly view: View2D;
  /** Where the viewport's top-left corner is, and where its sides lead, in pixels of the small picture. */
  readonly origin: Vec2;
  readonly right: Vec2;
  readonly down: Vec2;
  /** Device pixels per pixel of the small picture. */
  readonly scale: number;
}

const scaleOf = ({ matrix }: View2D): number => Math.hypot(matrix.a, matrix.b);

/** The view's `pixelSize`, or 0 where such a pixel is no larger than one of the device: it is drawn as any other then. */
export const shownPixelSize = (view: View2D, pixelRatio: number): number =>
  scaleOf(view) * pixelRatio * view.pixelSize > 1 ? view.pixelSize : 0;

export function pixelGrid(
  view: View2D,
  pixelRatio: number,
  viewport: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  } = view.viewport,
): PixelGrid | undefined {
  const pixelSize = shownPixelSize(view, pixelRatio);
  if (pixelSize === 0) return undefined;
  const scale = scaleOf(view) * pixelRatio * pixelSize;
  const inverse = mat2d.invert(mat2d.identity(), view.matrix);
  const corner = (x: number, y: number): Vec2 => {
    const p = mat2d.transformPoint({ x: 0, y: 0 }, inverse, viewport.x + x, viewport.y + y);
    return { x: p.x / pixelSize, y: p.y / pixelSize };
  };
  const { width, height } = viewport;
  const start = corner(0, 0);
  const [a, b, c] = [corner(width, 0), corner(0, height), corner(width, height)];
  const span = (axis: "x" | "y") => {
    const all = [start[axis], a[axis], b[axis], c[axis]];
    const min = Math.min(...all);
    // One pixel more on each side, which the scaling blends with.
    const size = Math.ceil(Math.max(...all) - min) + 3;
    return { from: Math.floor(min) - 1, size: Math.ceil(size / SIZE_STEP) * SIZE_STEP };
  };
  const [x, y] = [span("x"), span("y")];
  return {
    view: {
      ...view,
      matrix: {
        a: 1 / pixelSize,
        b: 0,
        c: 0,
        d: 1 / pixelSize,
        tx: OFF_CENTRE - x.from,
        ty: OFF_CENTRE - y.from,
      },
      viewport: { x: 0, y: 0, width: x.size, height: y.size },
      pixelSize: 0,
    },
    origin: { x: start.x - x.from, y: start.y - y.from },
    right: { x: a.x - start.x, y: a.y - start.y },
    down: { x: b.x - start.x, y: b.y - start.y },
    scale,
  };
}

/** Pixels per world unit that something on this layer is drawn at: of the device, or of the small picture. */
export function densityOf(view: View2D, layer: LayerDef | undefined, pixelRatio: number): number {
  const pixelSize = layer?.fullResolution ? 0 : shownPixelSize(view, pixelRatio);
  return pixelSize > 0 ? 1 / pixelSize : scaleOf(view) * pixelRatio;
}

/**
 * Every pixel of the picture keeps its size, also at 2.37 device pixels: colours only mix within the one device pixel
 * that the border between two of them crosses. Needs linear filtering.
 */
const FRAGMENT: PassFragment = {
  gl: `#version 300 es
precision highp float;
in vec2 vUv;
uniform sampler2D uTexture;
layout(std140) uniform passValues {
  vec2 uOrigin;
  vec2 uRight;
  vec2 uDown;
  float uScale;
};
out vec4 finalColor;
void main() {
  vec2 p = uOrigin + vUv.x * uRight + vUv.y * uDown;
  vec2 border = floor(p + 0.5);
  p = border + clamp((p - border) * uScale, -0.5, 0.5);
  finalColor = texture(uTexture, p / vec2(textureSize(uTexture, 0)));
}`,
  wgsl: (code) => code.PIXEL_PICTURE_WGSL,
};

/** Scales the small picture up to where the view goes. */
export class PixelPass {
  private readonly pass = new FullscreenPass(
    FRAGMENT,
    {
      uOrigin: { value: new Float32Array(2), type: "vec2<f32>" },
      uRight: { value: new Float32Array(2), type: "vec2<f32>" },
      uDown: { value: new Float32Array(2), type: "vec2<f32>" },
      uScale: { value: 1, type: "f32" },
    },
    ["uTexture"],
  );

  draw(renderer: Renderer, grid: PixelGrid, picture: Texture, target: Texture): void {
    const { uniforms } = this.pass;
    const { origin, right, down, scale } = grid;
    uniforms.uOrigin[0] = origin.x;
    uniforms.uOrigin[1] = origin.y;
    uniforms.uRight[0] = right.x;
    uniforms.uRight[1] = right.y;
    uniforms.uDown[0] = down.x;
    uniforms.uDown[1] = down.y;
    uniforms.uScale = scale;
    this.pass.draw(renderer, { uTexture: picture.source }, target);
  }

  destroy(): void {
    this.pass.destroy();
  }
}
