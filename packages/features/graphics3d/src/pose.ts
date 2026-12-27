import type { EntityId, World } from "@takten/ecs";
import type { Affine3D, Pose3D } from "@takten/math";
import { registerSpatialPointSampler3D, type SpatialPointSampler3D } from "@takten/render";
import { currentTransform3D, sampleTransform3D, Transform3D } from "@takten/transform";

export interface ModelPose3D {
  readonly source: string;
  readonly scene: string;
  /** Shared immutable identifiers from the delivered glTF. */
  readonly sceneData: {
    readonly nodes: readonly {
      readonly id: string;
      readonly translation: readonly number[];
      readonly rotation: readonly number[];
      readonly scale: readonly number[];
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
  /** Include all possible pose and attachment results in this display pass, even broken links. */
  targets?(): ReadonlySet<EntityId>;
  socket(entity: EntityId, id: string, alpha?: number): Affine3D | undefined;
  sample(entity: EntityId, alpha: number): ModelPose3D | undefined;
  /** Undefined for ordinary entities, null for a broken link. */
  attachment(entity: EntityId, alpha?: number): Affine3D | null | undefined;
}

const sources = new WeakMap<World, ModelPoseSource3D>();

export const graphics3DPointSampler: SpatialPointSampler3D = {
  sample(world, entity, socket, alpha) {
    if (!world.isActive(entity)) return undefined;
    if (socket !== undefined) return sampleSocket3D(world, entity, socket, alpha);
    const attached = sources.get(world)?.attachment(entity, alpha);
    if (attached !== undefined) return attached ?? undefined;
    if (!world.has(entity, Transform3D)) return undefined;
    return sampleTransform3D(world, entity, alpha);
  },
};

export function sampleSocket3D(world: World, entity: EntityId, socket: string, alpha?: number) {
  return sources.get(world)?.socket(entity, socket, alpha);
}

/** An animation plugin provides the same display pose to every spatial view of this World. */
export function registerModelPoseSource3D(world: World, source: ModelPoseSource3D): void {
  sources.set(world, source);
  registerSpatialPointSampler3D(world, graphics3DPointSampler);
}

const noTargets = new Set<EntityId>();

/** An unindexed source must be sampled for every model. */
export function modelPoseTargets3D(world: World): ReadonlySet<EntityId> | undefined {
  const source = sources.get(world);
  return source ? source.targets?.() : noTargets;
}

export function sampleModelPose3D(
  world: World,
  entity: EntityId,
  alpha: number,
): ModelPose3D | undefined {
  return sources.get(world)?.sample(entity, alpha);
}

export function sampleDrawable3D(world: World, entity: EntityId, alpha?: number): Affine3D | null {
  const attached = sources.get(world)?.attachment(entity, alpha);
  if (attached !== undefined) return attached;
  return alpha === undefined
    ? currentTransform3D(world, entity)
    : sampleTransform3D(world, entity, alpha);
}
