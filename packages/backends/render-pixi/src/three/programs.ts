import type { App } from "@takten/core";
import type { EntityId, World } from "@takten/ecs";
import { Billboard3D, Model3D, Primitive3D, Surface3D } from "@takten/graphics3d";
import {
  sampleSpatialMaterial,
  type SpatialMaterialValues,
  type SpatialShader,
} from "@takten/render";
import {
  CustomBlending,
  OneFactor,
  OneMinusSrcAlphaFactor,
  type Camera,
  type Material,
  type RenderTarget,
  type Texture,
  type Vector4,
} from "three";

export interface SurfaceProgram {
  readonly tint: Vector4;
  readonly material: Material;
  readonly shader: SpatialShader;
  update(values: SpatialMaterialValues, map?: Texture): void;
  bind(camera: Camera, width: number, height: number, capture?: RenderTarget): void;
}

export const surfaceSettings = {
  transparent: true,
  depthWrite: false,
  toneMapped: false,
  blending: CustomBlending,
  blendSrc: OneFactor,
  blendDst: OneMinusSrcAlphaFactor,
} as const;

interface Override {
  readonly drawable: NonNullable<ReturnType<typeof drawableOf>>;
  readonly epoch: number;
  readonly restore: number;
  readonly shader: SpatialShader;
  readonly values: SpatialMaterialValues;
}

function drawableOf(world: World, entity: EntityId) {
  if (world.has(entity, Primitive3D)) return Primitive3D;
  if (world.has(entity, Billboard3D)) return Billboard3D;
  if (world.has(entity, Model3D) && world.has(entity, Surface3D)) return Model3D;
  return undefined;
}

/** Application samples survive a device swap. A restore can reuse the full entity ID. */
export class SpatialMaterials {
  private readonly entries = new Map<World, Map<EntityId, Override>>();

  constructor(private readonly app: App) {}

  set(world: World, entity: EntityId, shader: SpatialShader, values: SpatialMaterialValues) {
    if (
      (world !== this.app.world &&
        (!this.app.hasPresentation || world !== this.app.presentation)) ||
      !world.isAlive(entity)
    ) {
      throw new Error(
        `[render-pixi] ${shader.sourceFile}: expected a live entity ${entity} in this app`,
      );
    }
    const drawable = drawableOf(world, entity);
    if (!drawable)
      throw new Error(
        `[render-pixi] ${shader.sourceFile}: entity ${entity} requires Primitive3D, Billboard3D or Model3D with Surface3D.slot`,
      );
    const sample = sampleSpatialMaterial(shader, values);
    let entries = this.entries.get(world);
    if (!entries) this.entries.set(world, (entries = new Map()));
    entries.set(entity, {
      drawable,
      epoch: this.app.timelineEpoch,
      restore: world.restoreCount,
      shader,
      values: sample,
    });
  }

  clear(world: World, entity: EntityId) {
    this.entries.get(world)?.delete(entity);
  }

  current(world: World) {
    const entries = this.entries.get(world);
    if (!entries) return;
    for (const [entity, binding] of entries) {
      if (
        binding.epoch !== this.app.timelineEpoch ||
        binding.restore !== world.restoreCount ||
        !world.isAlive(entity) ||
        drawableOf(world, entity) !== binding.drawable
      )
        entries.delete(entity);
    }
    return entries;
  }
}

export interface ProgramBinding {
  readonly program: SurfaceProgram;
  readonly material: Material;
  readonly handles: readonly number[];
  readonly values: SpatialMaterialValues;
}
