import type { EntityId } from "@takten/ecs";
import type { Rect } from "@takten/math";

import type { Shape2D } from "./shapes";

/**
 * One piece of static ground. Shape, offset and velocity are relative to the position and rotation of the owner; its scale
 * has no effect. What is left out is as in `Collider2D`.
 */
export interface StaticShape2D extends Shape2D {
  readonly offsetX?: number;
  readonly offsetY?: number;
  readonly layer?: number;
  readonly mask?: number;
  readonly friction?: number;
  readonly restitution?: number;
  readonly isSensor?: boolean;
  readonly oneWay?: boolean;
  readonly oneWayMargin?: number;
  /** The side that a one-way shape is solid from, as a unit vector. Default (0, -1). */
  readonly upX?: number;
  readonly upY?: number;
  /** Drags along what touches it, like `SurfaceVelocity2D`. */
  readonly velocityX?: number;
  readonly velocityY?: number;
  /** 0 to 255, for the game: hits and events carry it. Shapes of an owner with the same tag are like one collider. */
  readonly tag?: number;
}

/** Where a hit on static ground was. */
export interface GroundPart2D {
  readonly cx: number;
  readonly cy: number;
  /** Of the shape in its chunk. */
  readonly index: number;
  readonly tag: number;
  readonly shape: StaticShape2D;
}

export interface StaticSource2D {
  /**
   * The shapes of a loaded chunk. They must follow from the state of the simulation alone: physics asks again after a
   * restore, and may do so at any time. Must not change static ground, ask which chunks are loaded, or ask physics for anything.
   */
  shapesOf(owner: EntityId, cx: number, cy: number): readonly StaticShape2D[];
}

/** The chunks of one source. */
export interface StaticChunks2D {
  /** Loads a chunk, or says that the shapes of a loaded one changed. */
  put(owner: EntityId, cx: number, cy: number): void;
  remove(owner: EntityId, cx: number, cy: number): void;
  /** Also true for a loaded chunk without shapes. */
  isLoaded(owner: EntityId, cx: number, cy: number): boolean;
  /** In the order of owner, cy, cx. */
  eachLoaded(owner: EntityId, visit: (cx: number, cy: number) => void): void;
}

/**
 * Level geometry without an entity per shape: an owner, for example a tile layer, has chunks of shapes. Queries, events and
 * characters see it like static colliders of the owner, with a `part` or a tag that tells which shape it was.
 *
 * Its rules are listed in the README, each with the test that guards it.
 */
export interface StaticGround2DApi {
  /** At startup, in the same order on all machines. */
  addSource(source: StaticSource2D): StaticChunks2D;
  /**
   * For caches of what `eachOutline` gives. Goes up whenever that changes, also by a restore, and never back. It counts what
   * this App saw and differs between machines, so nothing in the simulation may depend on it.
   */
  readonly version: number;
  /** Adds the bounds of everything that changed since then to `out`. False: too long ago, look at everything again. */
  changesSince(version: number, out: Rect[]): boolean;
  /**
   * The shapes whose bounds overlap `box`, in world coordinates, ordered by owner, cy, cx and index; curves become corners.
   * Colliders of entities are not among them.
   */
  eachOutline(
    box: Rect,
    visit: (
      outline: readonly number[],
      closed: boolean,
      shape: StaticShape2D,
      owner: EntityId,
    ) => void,
    filter?: { readonly layers?: number },
  ): void;
}

export { StaticGround2D } from "./layer";
