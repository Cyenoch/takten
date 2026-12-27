import type { EntityId } from "@takten/ecs";
import { hashString, xxHash32Words, type Pose3D, type Vec3 } from "@takten/math";
import type { GeometryCatalog3D } from "@takten/physics3d";
import { planCharacter, type CharacterInput, type CharacterPlan } from "./character";
import { attachCollider, createBody, createCollider, groups } from "./create";
import type { Collider, Definition, Tables } from "./definitions";
import { Native } from "./native";
import { Queries } from "./queries";

export function interacts(row: Definition<Collider>, capsule: Definition<Collider>) {
  const c = row.data;
  return (
    row.a !== capsule.a &&
    !c.sensor &&
    (c.membership & capsule.data.filter) !== 0 &&
    (c.filter & capsule.data.membership) !== 0
  );
}

export function movingDependency(tables: Tables, capsule: Definition<Collider>) {
  for (const row of tables.colliders.rows.values()) {
    if (interacts(row, capsule) && tables.bodies.rows.get(row.a)!.data.type !== "fixed") return row;
  }
  return undefined;
}

export function upright(capsule: Definition<Collider>, pose: Pose3D) {
  const local = capsule.local ?? capsule.data;
  return pose.qx === 0 && pose.qz === 0 && local.qx === 0 && local.qz === 0;
}

/**
 * Rapier breaks simultaneous hits in tree traversal order. Moving leaves can reorder
 * a tied floor and wall, so both paths index only matching fixed solids in ID order.
 * The controller reads each unindexed capsule directly by handle.
 */
export class StaticIndex {
  readonly native: Native;
  readonly queries: Queries;
  readonly surfaces = new Map<EntityId, Definition<Collider>>();
  private removedCapsules = false;
  private cleanupBroadPhase?: Native["broadPhase"];
  private cleanupNarrowPhase?: Native["narrowPhase"];

  constructor(
    source: Native,
    tables: Tables,
    private readonly catalog: GeometryCatalog3D,
    capsule: Definition<Collider>,
    scratchCapacity: number,
  ) {
    const native = (this.native = new Native(source.raw));
    try {
      for (const row of tables.colliders.rows.values()) {
        if (!interacts(row, capsule)) continue;
        if (!native.bodyHandles.has(row.a)) {
          const transform = source.pose(source.bodyHandles.get(row.a)!, native.scratch);
          createBody(native, row.a, tables.bodies.rows.get(row.a)!.data, transform);
        }
        this.surfaces.set(row.id, row);
        // Use the committed geometry, including Rapier's compound and terrain acceleration data.
        const shape = source.colliders.coShape(source.colliderHandles.get(row.id)!);
        attachCollider(native, row, shape);
      }
      native.indexFixed();
      this.queries = new Queries(
        native,
        { rows: this.surfaces },
        catalog,
        tables.heightfields,
        "static",
        undefined,
        scratchCapacity,
      );
    } catch (error) {
      native.free();
      throw error;
    }
  }

  fingerprint() {
    const { colliders, colliderHandles, scratch } = this.native;
    const words = new Uint32Array(scratch.buffer);
    let revision = hashString(this.catalog.fingerprint);
    for (const row of this.surfaces.values()) {
      revision = xxHash32Words(new Uint32Array(row.values.buffer), revision);
      const handle = colliderHandles.get(row.id)!;
      colliders.coTranslation(handle, scratch);
      scratch[3] = 0;
      revision = xxHash32Words(words, revision);
      colliders.coRotation(handle, scratch);
      revision = xxHash32Words(words, revision);
    }
    return revision;
  }

  attach(tables: Tables, capsule: Definition<Collider>, pose: Pose3D) {
    const { native } = this;
    const id = capsule.a;
    if (!native.bodyHandles.has(id)) {
      if (this.removedCapsules) {
        // A step drains Rapier's modified and removed handles, but stepping
        // the fixed tree again can change the traversal order of tied hits.
        this.cleanupBroadPhase ??= native.own(new native.raw.RawBroadPhase());
        this.cleanupNarrowPhase ??= native.own(new native.raw.RawNarrowPhase());
        native.indexFixed(this.cleanupBroadPhase, this.cleanupNarrowPhase);
        this.removedCapsules = false;
      }
      createBody(native, id, tables.bodies.rows.get(id)!.data, pose);
      createCollider(native, capsule, this.catalog);
      // The controller reads its shape by handle. Keep it out of the fixed
      // broad phase even when a later binding drains pending removals.
      native.colliders.coSetEnabled(native.colliderHandles.get(capsule.id)!, false);
    } else {
      native.bodies.rbSetRotation(
        native.bodyHandles.get(id)!,
        pose.qx,
        pose.qy,
        pose.qz,
        pose.qw,
        false,
      );
    }
  }

  detach(capsule: Definition<Collider>) {
    const n = this.native;
    const collider = n.colliderHandles.get(capsule.id);
    if (collider !== undefined) {
      n.colliderHandles.delete(capsule.id);
      n.colliderIds.delete(collider);
      n.owners.delete(capsule.id);
    }
    const body = n.bodyHandles.get(capsule.a);
    if (body !== undefined) {
      // Removing the body also releases its one unindexed collider.
      n.bodies.remove(body, n.islands, n.colliders, n.softBodies, n.joints, n.articulations);
      n.bodyHandles.delete(capsule.a);
      n.bodyIds.delete(body);
      this.removedCapsules = true;
    }
  }

  position(id: EntityId, pose: Readonly<Vec3>) {
    const { bodies, colliders, bodyHandles } = this.native;
    bodies.rbSetTranslation(bodyHandles.get(id)!, pose.x, pose.y, pose.z, false);
    bodies.propagateModifiedBodyPositionsToColliders(colliders);
  }

  plan(input: CharacterInput, pose: Readonly<Vec3>, out?: CharacterPlan) {
    const { colliders, colliderHandles } = this.native;
    const handle = colliderHandles.get(input.collider)!;
    const height = input.previous!.halfHeight;
    if (colliders.coHalfHeight(handle) !== height) colliders.coSetHalfHeight(handle, height);
    this.position(input.entity, pose);
    return planCharacter(this.native, this.queries, input, out);
  }
}

/** One authoritative tree per active collision mask, distinct from all local predictors. */
export class StaticControllers {
  private readonly indexes = new Map<number, StaticIndex | null>();

  constructor(
    private readonly catalog: GeometryCatalog3D,
    private readonly scratchCapacity: number,
  ) {}

  clear(editedLayers = 0xffff) {
    for (const [key, index] of this.indexes) {
      // An edit can change an attached capsule (membership) or an obstacle
      // (filter). A capsule with no membership has no bit to track its edits.
      const membership = key >>> 16;
      const filter = key & 0xffff;
      if (membership && !((membership | filter) & editedLayers)) continue;
      index?.native.free();
      this.indexes.delete(key);
    }
  }

  plan(source: Native, tables: Tables, input: CharacterInput, pose: Pose3D) {
    const capsule = tables.colliders.rows.get(input.collider)!;
    if (!upright(capsule, pose)) return;
    const key = groups(capsule.data);
    let index = this.indexes.get(key);
    if (index === undefined) {
      index = movingDependency(tables, capsule)
        ? null
        : new StaticIndex(source, tables, this.catalog, capsule, this.scratchCapacity);
      this.indexes.set(key, index);
    }
    if (!index) return;
    index.attach(tables, capsule, pose);
    return index.plan(input, pose);
  }
}
