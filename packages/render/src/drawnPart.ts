import type { EntityId } from "@takten/ecs";
import type { Mat2d, Rect } from "@takten/math";

/** Last submitted regular sprite, with its actual post-squash and pixel-snapped transform. */
export interface DrawnSprite {
  readonly entity: EntityId;
  readonly world: "game" | "presentation";
  readonly layer: number;
  readonly matrix: Readonly<Mat2d>;
  readonly texture: number;
  readonly anchor: readonly [number, number];
  readonly trim?: readonly [number, number, number, number];
}

/** One picture of an entity, as it was drawn last. An entity with a sprite and a text has two. */
export interface DrawnPart {
  readonly entity: EntityId;
  readonly layer: number;
  /** From its own units to the world, or to the canvas on screen layers; with a parallax, as the main view has it. */
  readonly matrix: Readonly<Mat2d>;
  /** In its own units. */
  readonly bounds: Rect;
  /**
   * Whether a point is on the shape or closer to it than `reach`, all in its own units. Missing where no more than the
   * bounds is known.
   */
  readonly hit?: (x: number, y: number, reach?: number) => boolean;
}
