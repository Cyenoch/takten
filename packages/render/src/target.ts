import { defineComponent, f32, u32, u8 } from "@takten/ecs";
import type { AssetsApi } from "@takten/assets";

import type { View } from "./view";

/**
 * A `Camera2D` or `Camera3D` with this component draws into a texture. Texture cameras in both Worlds
 * draw before canvas views, sorted by camera order and then entity slot.
 */
export const RenderTarget2D = defineComponent(
  "RenderTarget2D",
  {
    /** Handle from `targetTexture`. */
    texture: u32(0),
    /** In texture pixels; one of them is one logical pixel of the camera. */
    width: u32(256),
    height: u32(256),
    /** Opacity of the camera's clear colour. 0 keeps only what is drawn, e.g. to fade a group as one. */
    clearAlpha: f32(1),
    /** 1 redraws every frame, 4 every fourth, 0 keeps the last picture. */
    everyFrames: u32(1),
    /** Requested geometry samples per spatial pixel: 1, 2 or 4. */
    samples: u8(1),
  },
  { storage: "sparse", capacity: 16 },
);

const PREFIX = "target:";

/** The texture a `RenderTarget2D` of this name draws into. In documents its path is `target:<name>`. */
export const targetTexture = (assets: Pick<AssetsApi, "byPath">, name: string): number =>
  assets.byPath("texture", PREFIX + name);

/** For backends: this texture path is drawn by a camera, not loaded from a file. */
export const isTargetPath = (path: string): boolean => path.startsWith(PREFIX);

/** A view that ends up in a texture. */
export interface TargetView {
  readonly view: View;
  readonly texture: number;
  readonly clearAlpha: number;
  readonly everyFrames: number;
  readonly samples?: number;
}
