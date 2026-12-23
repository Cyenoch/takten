import type { EntityId, World } from "@takten/ecs";
import type { Affine3D, Pose3D } from "@takten/math";
import { sampleTransform3D } from "@takten/transform";

export interface ModelPose3D {
  readonly source: string;
  readonly scene: string;
  /** Shared immutable identifiers from the delivered glTF. */
  readonly sceneData: {
    readonly nodes: readonly {
      readonly index: number;
      readonly parent: number;
      readonly weights?: readonly number[];
    }[];
  };
  readonly nodes: readonly {
    readonly index: number;
    readonly local: Readonly<Pose3D>;
    readonly weights: readonly number[];
  }[];
  readonly sampledChannels: number;
}

export interface ModelPoseSource3D {
  sample(entity: EntityId, alpha: number): ModelPose3D | undefined;
  /** Undefined for ordinary entities, null for a broken link. */
  attachment(entity: EntityId, alpha: number): Affine3D | null | undefined;
}

const sources = new WeakMap<World, ModelPoseSource3D>();

/** An animation plugin provides the same display pose to every spatial view of this World. */
export function registerModelPoseSource3D(world: World, source: ModelPoseSource3D): void {
  sources.set(world, source);
}

export function sampleModelPose3D(
  world: World,
  entity: EntityId,
  alpha: number,
): ModelPose3D | undefined {
  return sources.get(world)?.sample(entity, alpha);
}

export function sampleDrawable3D(world: World, entity: EntityId, alpha: number): Affine3D | null {
  const attached = sources.get(world)?.attachment(entity, alpha);
  return attached === undefined ? sampleTransform3D(world, entity, alpha) : attached;
}
