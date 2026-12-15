import type { EntityId } from "@takten/ecs";
import type { App } from "@takten/core";

import type { DebugDraw } from "./debug";

/** One line of a debug panel. */
export interface DebugRow {
  readonly name: string;
  readonly value: string;
  /** Steps it is indented by, for trees. */
  readonly depth?: number;
  readonly state?: "good" | "bad" | "busy";
  /** 0 to 1, oldest first. */
  readonly timeline?: readonly number[];
}

/** What a package shows about itself. All of it only reads the World, and runs between steps. */
export interface DebugLayerParts {
  /** Outlines in the world, every frame while the layer is on. */
  draw?(out: DebugDraw): void;
  /** Called when the layer is turned on; `stop` when it is turned off again. */
  watch?(): { rows(): readonly DebugRow[]; stop(): void };
  /** About an entity that was picked; empty if the package has nothing to say about it. */
  describe?(entity: EntityId): readonly DebugRow[];
  /** The entities at a point of the world, for picking. */
  entitiesAt?(x: number, y: number): readonly EntityId[];
}

/**
 * A package exports its layer from `@takten/<name>/debug`, and development builds pass it to `debugPlugin` of
 * `@takten/debug`. Nothing else imports that entry, so builds for players do not contain it.
 */
export interface DebugLayer {
  readonly name: string;
  /** Undefined if this App has nothing to show. Called once, when all contracts are there. */
  create(app: App): DebugLayerParts | undefined;
}
