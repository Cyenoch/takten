import {
  defineComponent,
  eid,
  isNullEntity,
  u32,
  type EntityId,
  type ReadonlyCursor,
} from "@takten/ecs";
import { NO_ASSET } from "@takten/assets";
import type { App } from "@takten/core";
import { mat2d, type Mat2d } from "@takten/math";
import { drawFields } from "@takten/shapes";
import {
  ChildOf,
  DrawnTransforms,
  Inherit2D,
  Transform2D,
  inheritedMatrix,
  worldMatrixNow,
} from "@takten/transform";

import { AnimationPlayer, AnimationStateMachine } from "./components";
import { Animations } from "./library";
import { PartFinder } from "./parts";
import { Bone2D } from "./skeleton";
import { MAX_VERTEX_BONES, type Skin } from "./skinData";

/** A mesh bent by bones. It is where its skeleton is; its own transform does not matter. */
export const SkinnedMesh2D = defineComponent(
  "SkinnedMesh2D",
  {
    ...drawFields,
    /** Handle from `Animations.skin`. */
    skin: u32(NO_ASSET),
    /** Entity above the bones; null is this entity. The mesh is in its space. */
    skeleton: eid(),
  },
  { storage: "sparse", capacity: 512 },
);

/**
 * Computes the vertices of `SkinnedMesh2D`s. Reads the simulation only, so renderers may use it, and allocates
 * nothing once it has seen the largest skin.
 */
export class Skinner {
  private readonly parts: PartFinder;
  private readonly motions: Mat2d[] = [];
  private readonly rest = mat2d.identity();
  private readonly local = mat2d.identity();
  private readonly drawn;
  private readonly inherit = { position: true, rotation: true, scale: true };
  /** Two for every bone with `Inherit2D` below another one. */
  private readonly frames: Mat2d[] = [];
  private alpha = 1;

  constructor(private readonly app: App) {
    this.parts = new PartFinder(
      app.world,
      (e) => app.world.has(e, AnimationPlayer) || app.world.has(e, AnimationStateMachine),
    );
    this.drawn = new DrawnTransforms(app.world);
  }

  /** The entity whose bones bend the mesh. */
  skeletonOf(entity: EntityId): EntityId {
    const skeleton = this.app.world.getField(entity, SkinnedMesh2D, "skeleton");
    return isNullEntity(skeleton) ? entity : skeleton;
  }

  /** x, y, ... in the space of the skeleton, for the bone transforms as they are now. */
  inSkeleton(entity: EntityId, out: Float32Array): void {
    const { world } = this.app;
    const { local } = this;
    const skeleton = this.skeletonOf(entity);
    this.deform(entity, skeleton, out, (bone, motion) => {
      mat2d.fromTRS(motion, 0, 0, 0, 1, 1);
      for (let e = bone; e !== skeleton; e = world.getTarget(e, ChildOf)) {
        // In a skeleton without an extent, `Inherit2D` changes nothing.
        if (world.has(e, Inherit2D) && !mat2d.isFlat(worldMatrixNow(world, skeleton, local))) {
          mat2d.invert(local, local);
          mat2d.multiply(motion, local, worldMatrixNow(world, bone, motion));
          return;
        }
        world.read(e, Transform2D, this.readLocal);
        mat2d.multiply(motion, local, motion);
      }
    });
  }

  /** x, y, ... in the world, `alpha` of the way from the previous step to the current one, like everything drawn. */
  inWorld(entity: EntityId, alpha: number, out: Float32Array): void {
    this.alpha = alpha;
    this.deform(entity, this.skeletonOf(entity), out, this.interpolated);
  }

  private readonly interpolated = (bone: EntityId, motion: Mat2d): void => {
    if (!this.drawn.at(motion, bone, this.alpha)) {
      throw new Error(`[animation] the bone ${bone} of a SkinnedMesh2D has no transform`);
    }
  };

  private readonly readLocal = (t: ReadonlyCursor<(typeof Transform2D)["schema"]>): void =>
    void mat2d.fromTRS(this.local, t.x, t.y, t.rotation, t.scaleX, t.scaleY);
  private readonly readRest = (b: ReadonlyCursor<(typeof Bone2D)["schema"]>): void =>
    void mat2d.fromTRS(this.local, b.restX, b.restY, b.restRotation, b.restScaleX, b.restScaleY);
  private readonly readInherit = (i: ReadonlyCursor<(typeof Inherit2D)["schema"]>): void => {
    this.inherit.position = i.position;
    this.inherit.rotation = i.rotation;
    this.inherit.scale = i.scale;
  };

  private deform(
    entity: EntityId,
    skeleton: EntityId,
    out: Float32Array,
    place: (bone: EntityId, motion: Mat2d) => void,
  ): void {
    const { app, parts, motions, rest } = this;
    const skin = app.get(Animations).skinOf(app.world.getField(entity, SkinnedMesh2D, "skin"));
    if (!app.world.isAlive(skeleton)) {
      throw new Error(
        `[animation] entity ${entity}: the skeleton ${skeleton} of its SkinnedMesh2D no longer exists`,
      );
    }
    parts.begin(skeleton);
    for (let i = 0; i < skin.bones.length; i++) {
      const bone = parts.find(skin.boneParts[i] as number);
      if (bone === undefined) {
        throw new Error(
          `[animation] skin "${skin.name}": no bone "${skin.bones[i]}" below ${skeleton}`,
        );
      }
      const motion = (motions[i] ??= mat2d.identity());
      place(bone, motion);
      const unbind =
        skin.unbind[i] ?? mat2d.invert(rest, this.readRestPose(rest, bone, skeleton, 0));
      mat2d.multiply(motion, motion, unbind);
    }
    blend(skin, motions, out);
  }

  /** Where the bone is in the rest pose, in the space of the skeleton. */
  private readRestPose(out: Mat2d, bone: EntityId, skeleton: EntityId, depth: number): Mat2d {
    const { world } = this.app;
    const { local, frames } = this;
    mat2d.fromTRS(out, 0, 0, 0, 1, 1);
    for (let e = bone; e !== skeleton; e = world.getTarget(e, ChildOf)) {
      if (world.has(e, Bone2D)) world.read(e, Bone2D, this.readRest);
      else world.read(e, Transform2D, this.readLocal);
      mat2d.multiply(out, local, out);
      if (!world.has(e, Inherit2D)) continue;
      const { tx, ty } = local;
      const above = (frames[depth] ??= mat2d.identity());
      const within = (frames[depth + 1] ??= mat2d.identity());
      this.readRestPose(above, world.getTarget(e, ChildOf), skeleton, depth + 2);
      const follows = world.getField(e, Inherit2D, "within");
      // In the rest pose the skeleton has not moved in what is above it.
      const inside = this.isBelow(follows, skeleton);
      if (inside) this.readRestPose(within, follows, skeleton, depth + 2);
      world.read(e, Inherit2D, this.readInherit);
      inheritedMatrix(above, above, inside ? within : null, this.inherit, tx, ty);
      return mat2d.multiply(out, above, out);
    }
    return out;
  }

  private isBelow(e: EntityId, skeleton: EntityId): boolean {
    let at = e;
    while (!isNullEntity(at) && at !== skeleton) at = this.app.world.getTarget(at, ChildOf);
    return e !== skeleton && at === skeleton;
  }
}

export function blend(skin: Skin, motions: readonly Mat2d[], out: Float32Array): void {
  const { positions, boneIndices, boneWeights, vertexCount } = skin;
  for (let v = 0; v < vertexCount; v++) {
    const x = positions[v * 2] as number;
    const y = positions[v * 2 + 1] as number;
    let sumX = 0;
    let sumY = 0;
    for (let i = v * MAX_VERTEX_BONES; i < (v + 1) * MAX_VERTEX_BONES; i++) {
      const weight = boneWeights[i] as number;
      if (weight === 0) continue;
      const m = motions[boneIndices[i] as number] as Mat2d;
      sumX += (m.a * x + m.c * y + m.tx) * weight;
      sumY += (m.b * x + m.d * y + m.ty) * weight;
    }
    out[v * 2] = sumX;
    out[v * 2 + 1] = sumY;
  }
}

/** Vertices (x, y, ...) of one mesh in the space of its skeleton, e.g. to test hits against its outline. */
export function skinVertices(app: App, entity: EntityId): Float32Array {
  const handle = app.world.getField(entity, SkinnedMesh2D, "skin");
  const out = new Float32Array(app.get(Animations).skinOf(handle).vertexCount * 2);
  new Skinner(app).inSkeleton(entity, out);
  return out;
}
